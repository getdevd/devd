import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";
import type {
  CardTimes,
  TrackerCard,
  TrackerCardDetail,
  TrackerError,
} from "../trackers/tracker.ts";

/** Minutes between two audits of the cache against a tracker listing. */
const DEFAULT_CACHE_AUDIT_MINUTES = 30;
/** The cached cards a pass re-reads in full to audit the cache. */
const DEFAULT_CACHE_AUDIT_READS = 2;

/** A stored copy: written by `keep` from a tracker read, so only its identity is checked. */
const StoredList = z.custom<TrackerCard>(
  (v) =>
    typeof v === "object" &&
    v !== null &&
    "id" in v &&
    typeof v.id === "string" &&
    "state" in v &&
    typeof v.state === "object",
);

const StoredCard = z.custom<TrackerCardDetail>(
  (v) => typeof v === "object" && v !== null && "id" in v && typeof v.id === "string",
);

/** What the closed list needs to know of a connection's states. */
export type ClosedRules = {
  /** True for a card in a closed state. */
  readonly isClosed: (card: TrackerCard) => boolean;
  /** Names the closed states the stored list was built for; another key rebuilds the list. */
  readonly key: string;
};

/** What one connection knows at the start of a pass: which cards the cache may answer. */
type Prep = {
  /** The cards the tracker says changed since the cursor. */
  readonly changed: ReadonlySet<string>;
  /** False when the query failed or no cached copy answers. */
  readonly usable: boolean;
  readonly queryOk: boolean;
  /** The failure of the change query, when it failed. */
  readonly error?: TrackerError;
};

/** The change query of a connection: the cards updated after `since`, or all when it is undefined. */
export type ChangeQuery = (
  since: number | undefined,
) => Promise<Result<TrackerCard[], TrackerError>>;

/** What the audit of one connection needs from the tracker; each call is bounded by the caller. */
export type AuditIo = {
  /** The id and update time of every open card; null when the listing is not possible. */
  readonly list: () => Promise<Result<CardTimes, TrackerError> | null>;
  /** True when a read of one more card is allowed in this pass. */
  readonly canRead: () => boolean;
  /** A read of one card from the tracker. It keeps nothing and counts as a read of the pass. */
  readonly read: (id: string) => Promise<Result<TrackerCardDetail, TrackerError>>;
};

const Fields = z.record(z.string(), z.unknown());

/** The top-level fields of two card copies that differ. */
function differing(old: TrackerCardDetail, fresh: TrackerCardDetail): string[] {
  const a = Fields.parse(JSON.parse(JSON.stringify(old)));
  const b = Fields.parse(JSON.parse(JSON.stringify(fresh)));
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return keys.filter((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null));
}

/**
 * The cache of the tick's card reads (table `tick_card_cache`), one pass at a time. Once per
 * connection and pass, one change query names the cards changed since the last successful
 * query. A card that is cached and not changed is answered from the
 * store and costs no tracker read. The store is the only cache; nothing is kept between passes
 * in memory.
 */
export class ChangedCards {
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #passStart: number;
  readonly #auditMs: number;
  readonly #auditReads: number;
  readonly #prep = new Map<string, Promise<Prep>>();
  /** The connections whose next closed list asks the change query again (see `refresh`). */
  readonly #stale = new Set<string>();
  /** The cards this pass read from the tracker, per connection: the pass asks no second read. */
  readonly #readNow = new Set<string>();
  /** The cards whose next read is made because of an open blocker (D1). */
  readonly #blockedNext = new Set<string>();
  #blocked = 0;
  #auditChecked = 0;
  #defects = 0;
  #audited = false;
  #changed = 0;
  #cached = 0;
  #read = 0;
  #ownShareReads = 0;
  #unseen = 0;
  #writes = 0;
  #queryOk = true;

  constructor(
    store: Store,
    clock: Clock,
    passStart: number,
    auditMinutes?: number,
    auditReads?: number,
  ) {
    this.#store = store;
    this.#clock = clock;
    this.#passStart = passStart;
    this.#auditMs = (auditMinutes ?? DEFAULT_CACHE_AUDIT_MINUTES) * 60_000;
    this.#auditReads = auditReads ?? DEFAULT_CACHE_AUDIT_READS;
  }

  /** The state of a connection for this pass; the first call runs the change query. */
  #prepare(connection: string, query: ChangeQuery, rules: ClosedRules): Promise<Prep> {
    const known = this.#prep.get(connection);
    if (known !== undefined) return known;
    const made = this.#makePrep(connection, query, rules);
    this.#prep.set(connection, made);
    return made;
  }

  async #makePrep(connection: string, query: ChangeQuery, rules: ClosedRules): Promise<Prep> {
    const none: Prep = { changed: new Set(), usable: false, queryOk: false };
    let sync: ReturnType<Store["tickCardSync"]>;
    try {
      sync = this.#store.tickCardSync(connection);
    } catch {
      this.#queryOk = false;
      return none;
    }
    // A failed query is never "nothing changed": the cursor stays and no copy answers.
    let changed: Set<string> | null = null;
    let cards: TrackerCard[] = [];
    let error: TrackerError | undefined;
    try {
      const res = await query(sync.cursor ?? undefined);
      if (res.ok) {
        cards = res.value;
        changed = new Set(res.value.map((c) => c.id));
      } else error = res.error;
    } catch {
      changed = null;
    }
    try {
      if (changed !== null) {
        // A changed card is dropped now: the cursor moves past its change even if it is not read.
        // A card this pass read after its last write keeps its copy, when the query runs again.
        const stale = [...changed].filter((id) => !this.#readNow.has(`${connection}\n${id}`));
        this.#store.dropTickCachedCards(connection, stale);
        this.#moveClosed(connection, sync, cards, rules);
      }
    } catch {
      this.#queryOk = false;
      return none;
    }
    if (changed === null) this.#queryOk = false;
    else this.#changed += changed.size;
    return {
      changed: changed ?? new Set(),
      usable: changed !== null,
      queryOk: changed !== null,
      ...(error === undefined ? {} : { error }),
    };
  }

  /** The closed list moves with the cursor. With no cursor the query named every card. */
  #moveClosed(
    connection: string,
    sync: ReturnType<Store["tickCardSync"]>,
    cards: readonly TrackerCard[],
    rules: ClosedRules,
  ): void {
    const put = cards.filter(rules.isClosed).map((c) => ({ id: c.id, card: JSON.stringify(c) }));
    const cursor = this.#passStart;
    const key = rules.key;
    if (sync.cursor === null)
      this.#store.updateTickClosed(connection, { put, drop: [], replace: true, key, cursor });
    else if (sync.closed_key === key) {
      const drop = cards.filter((c) => !rules.isClosed(c)).map((c) => c.id);
      this.#store.updateTickClosed(connection, { put, drop, replace: false, key, cursor });
    } else this.#store.setTickCardSync(connection, { cursor });
  }

  /**
   * The closed cards of a connection for this pass: the stored list, brought up to date by the
   * pass's one change query. With no complete list, `full` reads the closed cards once and the
   * list is stored. A failed change query or read is returned as the failure, never an older list.
   */
  async closed(
    connection: string,
    query: ChangeQuery,
    rules: ClosedRules,
    full: () => Promise<Result<TrackerCard[], TrackerError>>,
  ): Promise<Result<TrackerCard[], TrackerError>> {
    if (this.#stale.delete(connection)) this.#prep.delete(connection);
    const prep = await this.#prepare(connection, query, rules);
    const fail = (detail: string) => err<TrackerError>({ kind: "request-failed", detail });
    if (!prep.usable)
      return prep.error === undefined
        ? fail("the changed cards could not be read")
        : err(prep.error);
    try {
      if (this.#store.tickCardSync(connection).closed_key !== rules.key) {
        const read = await full();
        if (!read.ok) return read;
        this.#store.updateTickClosed(connection, {
          put: read.value.map((c) => ({ id: c.id, card: JSON.stringify(c) })),
          drop: [],
          replace: true,
          key: rules.key,
        });
        return ok(read.value);
      }
      const cards: TrackerCard[] = [];
      for (const text of this.#store.tickClosedCards(connection))
        cards.push(StoredList.parse(JSON.parse(text)));
      return ok(cards);
    } catch {
      return fail("the stored closed cards could not be read");
    }
  }

  /**
   * The cached copy of a card, or null when the tracker must be read: never cached, changed,
   * or a failed change query.
   */
  async lookup(
    connection: string,
    id: string,
    query: ChangeQuery,
    rules: ClosedRules,
  ): Promise<TrackerCardDetail | null> {
    const prep = await this.#prepare(connection, query, rules);
    // A changed card is read once: this pass's own read of it answers the later steps.
    if (!prep.usable || (prep.changed.has(id) && !this.#readNow.has(`${connection}\n${id}`)))
      return null;
    let text: string | null;
    try {
      text = this.#store.tickCachedCard(connection, id);
    } catch {
      return null;
    }
    if (text === null) {
      this.#unseen++;
      return null;
    }
    try {
      const detail = StoredCard.parse(JSON.parse(text));
      if (detail.id !== id) return null;
      // A card with an open blocker is never answered from the copy, unless this pass read it
      // already. Linear need not change the card when its blocker closes.
      const key = `${connection}\n${id}`;
      if (
        !this.#readNow.has(key) &&
        (!detail.blockersComplete || detail.blockedBy.some((b) => !b.done))
      ) {
        this.#blockedNext.add(key);
        return null;
      }
      this.#cached++;
      return detail;
    } catch {
      return null;
    }
  }

  /** Counts a read sent to the tracker (`ownShare`: made inside a step's own share, outside the pass cap); `blocked` ones are the reads of an open blocker. */
  noteRead(connection?: string, id?: string, ownShare = false): void {
    this.#read++;
    if (ownShare) this.#ownShareReads++;
    if (connection === undefined || id === undefined) return;
    if (this.#blockedNext.delete(`${connection}\n${id}`)) this.#blocked++;
  }

  /**
   * Forgets the change query of this pass for a connection: the next closed list asks again, and
   * so sees the cards changed since the pass began, the pass's own writes among them.
   */
  refresh(connection: string): void {
    this.#stale.add(connection);
  }

  /** Keeps the tracker's copy of a card. */
  keep(connection: string, detail: TrackerCardDetail): void {
    this.#readNow.add(`${connection}\n${detail.id}`);
    try {
      this.#store.putTickCachedCard(
        connection,
        detail.id,
        JSON.stringify(detail),
        detail.updatedAt,
        this.#clock.now(),
      );
    } catch {
      // A copy that cannot be stored is only a later read.
    }
  }

  /** A write by the tick to a card: its cached copy is gone. */
  drop(connection: string, id: string): void {
    this.#writes++;
    // The pass's own read of the card is older than the write.
    this.#readNow.delete(`${connection}\n${id}`);
    try {
      this.#store.dropTickCachedCards(connection, [id]);
    } catch {
      // A copy that cannot be dropped is replaced by the audit.
    }
  }

  #defect(connection: string, card: string, fields: string[], mechanism: string): void {
    this.#defects++;
    try {
      this.#store.appendEvent("tick.cache-defect", { connection, card, fields, mechanism });
    } catch {
      // A defect that cannot be written is still counted in the pass.
    }
  }

  /**
   * The audit of one connection, at the end of a pass. When `tick.cache_audit_minutes` have
   * passed, one listing of the open cards finds the cached copies older than the tracker's
   * update time that the change query should have listed; each is a defect and is dropped.
   * Then the cached cards with the oldest read are read in full and compared field by field.
   * It writes events only. A failed query finds no defect and moves no time.
   */
  async audit(ios: ReadonlyMap<string, AuditIo>): Promise<void> {
    this.#audited = true;
    for (const [connection, io] of ios) {
      let sync: ReturnType<Store["tickCardSync"]>;
      try {
        sync = this.#store.tickCardSync(connection);
      } catch {
        continue;
      }
      if (sync.audit_at === null || this.#passStart - sync.audit_at >= this.#auditMs)
        await this.#auditListing(connection, io);
    }
    if (this.#auditReads > 0) await this.#auditRereads(ios);
  }

  /** The listing half of the audit: the cached copies that are older than the tracker's time. */
  async #auditListing(connection: string, io: AuditIo): Promise<void> {
    let listed: Result<CardTimes, TrackerError> | null;
    try {
      listed = await io.list();
    } catch {
      return;
    }
    if (!listed?.ok) return;
    try {
      const cached = new Map(
        this.#store.tickCachedTimes(connection).map((c) => [c.card_id, c.updated_at]),
      );
      this.#auditChecked += listed.value.cards.length;
      this.#store.appendEvent("tick.cache-audit", {
        connection,
        listed: listed.value.cards.length,
        pages: listed.value.pages,
      });
      for (const card of listed.value.cards) {
        const at = cached.get(card.id);
        if (at === undefined || card.updatedAt <= at) continue;
        this.#store.dropTickCachedCards(connection, [card.id]);
        this.#defect(connection, card.id, ["updatedAt"], "change query");
      }
      this.#store.setTickCardSync(connection, { audit_at: this.#passStart });
    } catch {
      // A store that fails leaves the audit time, so the listing is made again.
    }
  }

  /** The re-read half of the audit: the oldest cached cards are read in full and compared. */
  async #auditRereads(ios: ReadonlyMap<string, AuditIo>): Promise<void> {
    let rows: { connection: string; card_id: string; detail: string }[];
    try {
      rows = this.#store.tickOldestCached([...ios.keys()], this.#auditReads);
    } catch {
      return;
    }
    for (const row of rows) {
      const io = ios.get(row.connection);
      if (io === undefined) continue;
      const connection = row.connection;
      // A card the pass read from the tracker is verified.
      const verified = this.#readNow.has(`${connection}\n${row.card_id}`);
      if (!verified && !io.canRead()) return;
      this.#auditChecked++;
      if (verified) continue;
      let res: Result<TrackerCardDetail, TrackerError>;
      try {
        res = await io.read(row.card_id);
      } catch {
        return;
      }
      // A failed read never drops the copy.
      if (!res.ok) continue;
      this.#compare(connection, row.card_id, row.detail, res.value);
      this.keep(connection, res.value);
    }
  }

  /** Records a defect for each field of the stored copy that differs from the fresh one. */
  #compare(connection: string, card: string, stored: string, fresh: TrackerCardDetail): void {
    try {
      const fields = differing(StoredCard.parse(JSON.parse(stored)), fresh);
      if (fields.length > 0) this.#defect(connection, card, fields, "unknown");
    } catch {
      // A copy that cannot be read is replaced by the caller.
    }
  }

  /** Appends the `tick.card-reads` event of the pass; none when no card was asked for. */
  report(store: Pick<Store, "appendEvent">): void {
    if (this.#prep.size === 0 && !this.#audited) return;
    store.appendEvent("tick.card-reads", {
      changed: this.#changed,
      cached: this.#cached,
      read: this.#read,
      own_share_reads: this.#ownShareReads,
      cap_reads: this.#read - this.#ownShareReads,
      query_ok: this.#queryOk,
      unseen: this.#unseen,
      writes: this.#writes,
      blocked: this.#blocked,
      audit_checked: this.#auditChecked,
      defects: this.#defects,
    });
  }
}
