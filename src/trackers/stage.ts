import { type CardStage, stageOfEventState } from "../core/card-stage.ts";
import type { Clock } from "../core/clock.ts";
import type { Config } from "../core/config.ts";
import { trackerId, trackerIdOf } from "../core/ids.ts";
import type { Logger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { OWNS_KEYS, type OwnsKey, ownsValues } from "../core/scope.ts";
import type { CardTrackerRow, Store, WrittenStage } from "../core/store.ts";
import { observeFailure } from "../tick/blocker.ts";
import {
  buildConnection,
  type CardAccess,
  type CardCache,
  type CardError,
  type CardView,
  type ConnectionConfig,
  connectionTeams,
  describeCardError,
  keyIn,
  liveEngineerRefusal,
  moveCard,
  type OpenConnection,
  observeKnownCard,
  observeOneCard,
  returnCard,
} from "./cards.ts";
import { outOfScopeRefusal } from "./scope.ts";
import type { TrackerCard, TrackerFactory } from "./tracker.ts";

/**
 * The refusal of a stage move for a card outside the scope of `owns`, else null. It runs before
 * the stored stage changes, so a card that devd may not write gets no `card.moved` event either.
 * With a tracker the item is read now, for this move. Without one (a worker, or a person with no
 * key) nothing is sent and nothing is judged: the store of a worker has no row of the card, so
 * it cannot know the scope. The stored stage changes, and HQ checks the item at the write.
 */
async function outsideScope(
  access: CardAccess,
  card: string,
): Promise<{ kind: "refused"; detail: string } | null> {
  if ("keyless" in access) return null;
  // The tracker behind the check reads the item now and logs a refusal; any other tracker has none.
  const allowed = await access.tracker.allowsWrite?.(trackerId(card), "move");
  // A card that cannot be read gets its own error at the write.
  return allowed === undefined || allowed.ok || allowed.error.kind !== "out-of-scope"
    ? null
    : outOfScopeRefusal(card, "move");
}

/** The stage the tracker should show for a card, or null when it already does or never was told. */
function wantedWrite(stage: CardStage, row: CardTrackerRow | null): WrittenStage | null {
  if (row === null) return null;
  const drifting = row.drift > 0;
  if (row.written_stage === stage) return drifting ? stage : null;
  return stage;
}

/** The move state that `moveCard` takes for a written stage. */
const MOVE_OF: Readonly<Record<WrittenStage, "backlog" | "ready" | CardStage>> = {
  todo: "ready",
  in_progress: "in_progress",
  in_review: "in_review",
  done: "done",
  canceled: "canceled",
  backlog: "backlog",
};

/**
 * The projection: sends the card's stored stage to the tracker when the tracker was not told it
 * or showed another one at the last read. The write is recorded in `written_stage` when the send
 * works and left alone when it fails. A card devd never wrote has nothing to send.
 */
async function projectStage(
  cache: CardCache,
  open: OpenConnection,
  card: string,
  options?: { readonly currentId?: string; readonly force?: boolean; readonly plainTodo?: boolean },
): Promise<Result<CardView | null, CardError>> {
  // A card the store names already is a key; a bare id is read in the connection's namespace.
  const key = cache.store.cardStageRow(card) === null ? keyIn(open, card) : card;
  const stage = cache.store.cardStage(key);
  if (cache.store.cardStageRow(key) === null && options?.force !== true) return ok(null);
  // `force` is a deliberate show of the stage, as the groom pass takes a card out of the backlog.
  const wanted =
    options?.force === true ? stage : wantedWrite(stage, cache.store.cardTrackerRow(key));
  if (wanted === null) return ok(null);
  if (options?.plainTodo === true) {
    const sent = await returnCard(cache, open, card, "todo", { wrote: "todo" });
    return sent.ok ? ok(sent.value) : sent;
  }
  if (wanted === "backlog") {
    const back = await returnCard(cache, open, card, "backlog", { wrote: "backlog" });
    return back.ok ? ok(back.value) : back;
  }
  return moveCard(cache, open, card, MOVE_OF[wanted], {
    wrote: wanted,
    ...(options?.currentId === undefined ? {} : { currentId: options.currentId }),
  });
}

/** A worker's way to HQ's store for a stage change: the error text of a failed send, or null. */
export type HqStages = {
  /** The error text of a failed send, null when HQ took it, or the stage HQ holds when it moved on. */
  readonly send: (data: {
    card: string;
    connection: string;
    from: CardStage;
    to: CardStage;
    cause: string;
  }) => Promise<string | null | { readonly held: CardStage }>;
  readonly warn: (line: string) => void;
};

/** What `moveStage` did. `failure` is the tracker write that failed; the stored stage changed anyway. */
export type StageMove = {
  readonly changed: boolean;
  readonly stage: CardStage;
  readonly failure: CardError | string | null;
  readonly view: CardView | null;
};

/**
 * Sends the card's stored stage to HQ when the last send did not carry it. A send that works is
 * kept as `written_stage` of the worker's own row, so a failed one is sent again by the next call.
 */
export async function sendStageToHq(
  store: Store,
  hq: HqStages,
  connection: string,
  card: string,
  cause: string,
  from?: CardStage,
): Promise<string | null> {
  const stage = store.cardStage(card);
  const written = store.cardTrackerRow(card)?.written_stage ?? null;
  if (written === stage) return null;
  // The stage this worker expects HQ to hold: the one it read, else the one of the pending move's
  // own event (a retry), else the one it last sent.
  const moved = store.eventWhere("card.moved", { card }, "newest");
  const pending = moved?.data.state === stage ? stageOfEventState(moved.data.from) : null;
  const known = written ?? "todo";
  const answer = await hq.send({
    card,
    connection,
    from: from ?? pending ?? known,
    to: stage,
    cause,
  });
  if (typeof answer === "object" && answer !== null) {
    // HQ moved on since this worker read the card: its stage stands, and this worker follows it.
    store.setCardStage(card, stage, answer.held, "hq-stage", { connection });
    store.setWrittenStage(card, answer.held);
    const held = `HQ holds the stage ${answer.held} for ${card}`;
    hq.warn(`could not send the stage of ${card} (${stage}) to HQ: ${held}\n`);
    return held;
  }
  const failure = answer;
  if (failure !== null) {
    hq.warn(`could not send the stage of ${card} (${stage}) to HQ: ${failure}\n`);
    return failure;
  }
  store.setWrittenStage(store.cardStageRow(card)?.card ?? card, stage);
  return null;
}

/**
 * Changes a card's stage and projects it. `from` is the stage the caller read; it defaults to the
 * stored one. With a tracker key the projection runs at once; with `hq` (a worker) the change goes
 * to HQ's store, where HQ projects it; with neither, the next poll with a key does. The
 * stored stage is the truth, so a failed send is returned and never undoes it.
 */
export async function moveStage(
  cache: CardCache,
  access: CardAccess,
  card: string,
  to: CardStage,
  cause: string,
  options: {
    readonly from?: CardStage;
    readonly hq?: HqStages | null;
    readonly extra?: Readonly<Record<string, string | number>>;
    readonly currentId?: string;
    /** Send the stage even when the tracker row says it was written: a card leaves the backlog. */
    readonly force?: boolean;
    /** With `force`: show the connection's Todo state, which is not its ready state. */
    readonly plainTodo?: boolean;
    /** Read before the stage changes: a returned line refuses the move and nothing is stored. */
    readonly guard?: () => Promise<string | null> | string | null;
    /**
     * Runs in the transaction that stores the stage, after `outsideScope` and `guard` passed and
     * before the tracker write, when the card is at `to`. A throw undoes the stage.
     */
    readonly record?: () => void;
  } = {},
): Promise<StageMove> {
  const { store } = cache;
  const key = keyIn(access, card);
  const outside = await outsideScope(access, key);
  if (outside !== null) {
    return { changed: false, stage: store.cardStage(key), failure: outside, view: null };
  }
  const refusal = await options.guard?.();
  if (refusal != null) {
    return {
      changed: false,
      stage: store.cardStage(key),
      failure: { kind: "refused", detail: refusal },
      view: null,
    };
  }
  const from = options.from ?? store.cardStage(key);
  const set = store.atomically(() => {
    const stored = store.setCardStage(key, from, to, cause, {
      connection: access.name,
      ...options.extra,
    });
    if (stored.stage === to) options.record?.();
    return stored;
  });
  const hq = options.hq ?? null;
  if (hq !== null) {
    const failure = await sendStageToHq(
      store,
      hq,
      access.name,
      key,
      cause,
      set.changed ? from : undefined,
    );
    return { ...set, failure, view: null };
  }
  if (!("tracker" in access)) return { ...set, failure: null, view: null };
  const sent = await projectStage(cache, access, card, {
    ...(options.currentId === undefined ? {} : { currentId: options.currentId }),
    ...(options.force === true ? { force: true } : {}),
    ...(options.plainTodo === true ? { plainTodo: true } : {}),
  });
  return sent.ok
    ? { ...set, failure: null, view: sent.value }
    : { ...set, failure: sent.error, view: null };
}

/**
 * `moveStage` as one step of another command, whose result never depends on it: a failed send is
 * logged and returned as a warning line.
 */
export async function moveStageAside(
  cache: CardCache & { readonly logger: Logger },
  access: CardAccess,
  card: string,
  to: CardStage,
  cause: string,
  options: Parameters<typeof moveStage>[5] = {},
): Promise<string | null> {
  const moved = await moveStage(cache, access, card, to, cause, options);
  if (moved.failure === null) return null;
  const why = typeof moved.failure === "string" ? moved.failure : describeCardError(moved.failure);
  const warning = `could not move ${card} to ${to}: ${why}`;
  cache.logger.log({ kind: "message", level: "warn", text: warning });
  return warning;
}

/**
 * Sends the card back to the backlog. A card with a live Engineer session is refused. The stored
 * stage goes to `backlog` against the stage read first; when the send works `written_stage` is
 * `backlog`, and when it fails the stage stays `backlog` and the projection sends it again.
 */
export async function moveToBacklog(
  cache: CardCache,
  open: OpenConnection,
  card: string,
  cause: string,
): Promise<Result<CardView, CardError>> {
  const key = keyIn(open, card);
  const outside = await outsideScope(open, key);
  if (outside !== null) return err(outside);
  const refused = liveEngineerRefusal(cache, open, card);
  if (refused !== null) return err({ kind: "refused", detail: refused });
  // The stage the caller read is the one compared and, when the send fails, the one put back.
  const from = cache.store.cardStage(key);
  const set = cache.store.setCardStage(key, from, "backlog", cause, { connection: open.name });
  if (!set.changed && set.stage !== "backlog")
    return err({ kind: "refused", detail: `${card} moved to ${set.stage} meanwhile` });
  const sent = await returnCard(cache, open, card, "backlog", { wrote: "backlog" });
  // A failed send leaves the stored stage at `backlog` and `written_stage` as it was; the same
  // command or the next projection pass sends again.
  return sent;
}

/** Whether a ship call recorded the card's landing on this connection. */
function landedOn(store: Store, connection: string, card: string): boolean {
  return store.eventExists("card.landed", { card, connection });
}

/**
 * Moves the card to `in_review` as one step of `devd review`. A card that already landed on the
 * connection is left for the acceptance rule.
 */
export async function moveStageVia(
  cache: CardCache & { readonly logger: Logger },
  access: CardAccess,
  card: string,
  to: CardStage,
  cause: string,
  hq: HqStages | null = null,
): Promise<string | null> {
  if (landedOn(cache.store, access.name, card)) return null;
  return moveStageAside(cache, access, card, to, cause, { hq });
}

export type ApplyDeps = {
  readonly store: Store;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly config: Config;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly factory: TrackerFactory;
  /** The tracker for the single-card reads of open cards, when it differs from `factory`. */
  readonly readFactory?: TrackerFactory;
};

/** The pass key of the poll's projection stage. */
const MOVE_PASS = "move";

/** The connection a card's rows name: its newest stage event, else the tracker cache. */
export function connectionOfCard(store: Store, card: string): string | null {
  const moved = store.eventWhere("card.moved", { card }, "newest");
  if (typeof moved?.data.connection === "string") return moved.data.connection;
  const id = card.slice(card.indexOf("_") + 1);
  return store.trackerCardById(id)?.connection ?? null;
}

/** The cards whose stored stage the tracker was not told or showed differently at the last read. */
export function cardsToProject(store: Store): { card: string; connection: string }[] {
  const out: { card: string; connection: string }[] = [];
  const stages = store.listCardStages();
  const twinned = (bare: string): boolean =>
    !bare.includes("_") &&
    stages.some((s) => s.card.endsWith(`_${bare}`) && !s.card.startsWith("unresolved_"));
  for (const stage of stages) {
    // A bare row whose namespaced twin exists is not listed: the twin sends the one stage.
    if (twinned(stage.card)) continue;
    if (wantedWrite(stage.stage, store.cardTrackerRow(stage.card)) === null) continue;
    const connection = connectionOfCard(store, stage.card);
    if (connection !== null) out.push({ card: stage.card, connection });
  }
  return out;
}

/** How old an observation is before a card gets a single-card read of its own. */
const OBSERVE_AFTER_MS = 5 * 60 * 1000;
/** The most single-card reads one pass makes. */
const OBSERVE_PER_PASS = 50;

/**
 * Reads, oldest observation first, the cards that devd wrote a stage for, whose stage is not closed
 * and whose tracker row the poll's open read did not refresh, so a card that a person closed in the
 * tracker is observed. At most 50 a pass.
 */
export function cardsToObserve(store: Store, now: number): { card: string; connection: string }[] {
  const cutoff = now - OBSERVE_AFTER_MS;
  return store
    .listCardStages()
    .filter((s) => s.stage !== "done" && s.stage !== "canceled")
    .flatMap((s) => {
      const row = store.cardTrackerRow(s.card);
      if (row === null || row.written_stage === null) return [];
      if (row.observed_at !== null && row.observed_at >= cutoff) return [];
      const connection = connectionOfCard(store, s.card);
      return connection === null ? [] : [{ card: s.card, connection, at: row.observed_at ?? 0 }];
    })
    .sort((a, b) => a.at - b.at)
    .slice(0, OBSERVE_PER_PASS)
    .map(({ card, connection }) => ({ card, connection }));
}

/** The union of the `owns` of the projects that use the connection; undefined when none sets one. */
function ownsOfConnection(config: Config, name: string): { [K in OwnsKey]?: string[] } | undefined {
  const merged: { [K in OwnsKey]?: string[] } = {};
  for (const project of Object.values(config.projects ?? {})) {
    if (project.connection !== name || project.owns === undefined) continue;
    for (const key of OWNS_KEYS) {
      const values = ownsValues(project.owns, key);
      if (values.length > 0) merged[key] = [...new Set([...(merged[key] ?? []), ...values])];
    }
  }
  return Object.keys(merged).length === 0 ? undefined : merged;
}

/**
 * The connection of a name, opened without a project: it carries the union of the `owns` of the
 * projects that use it, so a write through it is checked against a real scope. A connection that
 * no project uses, or whose projects set no `owns`, has none and every write stays refused.
 */
export function connectionWithoutProject(config: Config, name: string): ConnectionConfig | null {
  const connection = config.connections?.[name];
  if (connection === undefined) return null;
  const owns = ownsOfConnection(config, name);
  const teams = connectionTeams(config, name);
  const scoped = owns === undefined ? connection : { ...connection, owns };
  return {
    name,
    connection: teams === undefined || scoped.kind !== "linear" ? scoped : { ...scoped, teams },
    ...(owns === undefined ? {} : { owns }),
  };
}

/**
 * The cards of a connection that the pass's snapshot holds, by id, or null when it cannot be read.
 * The pass wrapper answers the list from its one open read and its stored closed list.
 */
async function snapshotCards(open: OpenConnection): Promise<Map<string, TrackerCard> | null> {
  const states = await open.tracker.states();
  if (!states.ok) return null;
  const list = await open.tracker.cardsInStates(states.value.map((st) => st.id));
  return list.ok ? new Map(list.value.map((c) => [c.id, c])) : null;
}

/**
 * Observes the due cards. A card that the snapshot of its connection holds is taken from it, which
 * stamps and stores what it shows, a person's cancel included. Only a card the snapshot lacks, or
 * all of them when the snapshot cannot be read, gets a single-card read.
 */
async function observeStaleCards(
  deps: ApplyDeps,
  opened: Map<string, ReturnType<typeof buildConnection>>,
): Promise<void> {
  const snaps = new Map<string, Map<string, TrackerCard> | null>();
  for (const due of cardsToObserve(deps.store, deps.clock.now()))
    await observeDue(deps, opened, snaps, due);
}

/** The connection under `key`, built once for the pass; null when it cannot be built. */
function openedAs(
  deps: ApplyDeps,
  opened: Map<string, ReturnType<typeof buildConnection>>,
  key: string,
  name: string,
  factory: TrackerFactory,
): OpenConnection | null {
  const selected = connectionWithoutProject(deps.config, name);
  if (selected === null) return null;
  if (!opened.has(key)) opened.set(key, buildConnection(deps.config, selected, deps.env, factory));
  const open = opened.get(key);
  return open?.ok === true ? open.value : null;
}

async function observeDue(
  deps: ApplyDeps,
  opened: Map<string, ReturnType<typeof buildConnection>>,
  snaps: Map<string, Map<string, TrackerCard> | null>,
  { card, connection: name }: { card: string; connection: string },
): Promise<void> {
  const cache = { store: deps.store, clock: deps.clock };
  // The single reads do not use the pass's counted tracker: its cap of card reads belongs to the tick.
  const alone = openedAs(deps, opened, `read:${name}`, name, deps.readFactory ?? deps.factory);
  if (alone === null) return;
  const listed = openedAs(deps, opened, `list:${name}`, name, deps.factory);
  if (!snaps.has(name)) snaps.set(name, listed === null ? null : await snapshotCards(listed));
  const held = snaps.get(name)?.get(trackerIdOf(card));
  if (held !== undefined && listed !== null) observeKnownCard(cache, listed, held);
  else await observeOneCard(cache, alone, trackerIdOf(card));
}

/**
 * The poll's projection stage: sends each card's stored stage that the tracker lacks, and a card
 * a person moved in the tracker gets its stored stage again. A send that fails stays for the next
 * pass; the third pass in a row with the same error opens a blocker for the card's TL.
 */
export async function applyStageProjections(
  deps: ApplyDeps,
  scope?: { readonly card: string },
): Promise<string[]> {
  const { store } = deps;
  const warnings: string[] = [];
  const opened = new Map<string, ReturnType<typeof buildConnection>>();
  if (scope === undefined) store.beginPass(MOVE_PASS);
  if (scope === undefined) {
    // A pair of a bare row and a namespaced row is one card: join it before anything is sent.
    store.joinStageRows();
    await observeStaleCards(deps, opened);
  }
  for (const { card, connection } of cardsToProject(store)) {
    if (scope !== undefined && scope.card !== card) continue;
    const warning = await projectOne(deps, opened, connection, card);
    if (warning === null) continue;
    deps.logger.log({ kind: "message", level: "warn", text: warning });
    warnings.push(warning);
    if (scope === undefined) noteMoveFailure(deps, connection, card, warning);
  }
  if (scope === undefined) store.endPass(MOVE_PASS);
  return warnings;
}

/** Projects one card on its connection; the warning text of a failure, or null. */
async function projectOne(
  deps: ApplyDeps,
  opened: Map<string, ReturnType<typeof buildConnection>>,
  name: string,
  card: string,
): Promise<string | null> {
  const fail = (why: string) => `could not move ${card}: ${why}`;
  const selected = connectionWithoutProject(deps.config, name);
  if (selected === null) return fail(`connection "${name}" is not in the config`);
  if (!opened.has(name))
    opened.set(name, buildConnection(deps.config, selected, deps.env, deps.factory));
  const open = opened.get(name);
  if (open === undefined || !open.ok)
    return fail(open === undefined ? "no connection" : describeCardError(open.error));
  const sent = await projectStage({ store: deps.store, clock: deps.clock }, open.value, card);
  return sent.ok ? null : fail(describeCardError(sent.error));
}

/** Stores a failed projection as a card error of the stage `move`, with the error text. */
function noteMoveFailure(deps: ApplyDeps, connection: string, card: string, error: string): void {
  try {
    deps.store.appendEvent("card.move-failed", { card, stage: "move", error });
    const project =
      deps.store.newestEngineerSession(card)?.project ??
      Object.entries(deps.config.projects ?? {}).find(([, p]) => p.connection === connection)?.[0];
    if (project === undefined) return;
    observeFailure(deps.store, project, card, "move", error, MOVE_PASS);
  } catch {
    // A count that cannot be stored never changes the queue.
  }
}
