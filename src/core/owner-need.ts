import { readFileSync } from "node:fs";
import { join } from "node:path";
import { blockerRoute } from "./blocker-route.ts";
import { namespaceOf } from "./card-namespaces.ts";
import { type Config, HQ_MACHINE } from "./config.ts";
import { engineerName, parseCardKey, storedKey, UNRESOLVED_NAMESPACE } from "./ids.ts";
import {
  ASK_BLOCKER,
  type BlockerRow,
  type EventRow,
  type MessageRow,
  type Store,
} from "./store.ts";

/** An input only the owner can give: a key, a token, a Mac run or a spend yes. */
export type OwnerNeed = {
  /** The id of the `owner_need.added` event. */
  readonly id: number;
  readonly card: string;
  readonly what: string;
  /** The variable whose presence in the machine's credentials file meets the need; null for a need the owner meets by hand. */
  readonly env: string | null;
  readonly machine: string;
  /** The devd project that owns the card, when known. */
  readonly project: string | null;
  readonly by: string;
  /** The cause kind and resource name of the need; null for a need stored before they existed. */
  readonly kind: string | null;
  readonly resource: string | null;
  /** A shell command that exits 0 when the need is met; devd runs it on the need's machine. */
  readonly check: string | null;
  /** The test kit whose resource the need asks for; null for a need of one card. */
  readonly kit: string | null;
  readonly at: number;
  /** The words stored with the need that count as the owner's answer in free text; none: the fixed list. */
  readonly reply: readonly string[];
  /**
   * The holder of the need's blocker: `owner`, `em` or `tl:<project>`; null when the need has no
   * open blocker yet. Only a need held by `owner` is shown to the owner.
   */
  readonly holder: string | null;
};

const ADDED = "owner_need.added";
const MET = "owner_need.met";
const CLOSED = "owner_need.closed";
const TOLD_EM = "owner_need.em-told";

/** The kinds that end a need. An EM notice does not. */
const ENDS = new Set([MET, CLOSED]);

/** The reply words of a need stored without any. */
const DEFAULT_REPLY_WORDS: readonly string[] = [
  "yes",
  "no",
  "done",
  "accept",
  "redo",
  "approve",
  "reject",
  "grant",
  "skip",
];

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** The reply words that count for a need: its own, else the fixed list. */
export const needReplyWords = (n: Pick<OwnerNeed, "reply">): readonly string[] =>
  n.reply.length > 0 ? n.reply : DEFAULT_REPLY_WORDS;
const replyWordsOf = needReplyWords;

function replyOf(v: unknown): readonly string[] {
  return Array.isArray(v) ? v.filter((w): w is string => typeof w === "string" && w !== "") : [];
}

function needOf(e: EventRow, holder: string | null = null): OwnerNeed | null {
  const card = text(e.data.card);
  const what = text(e.data.what);
  if (card === null || what === null) return null;
  const { kind: needKind } = e.data;
  return {
    id: e.id,
    card,
    what,
    env: text(e.data.env),
    machine: text(e.data.machine) ?? HQ_MACHINE,
    project: text(e.data.project),
    by: text(e.data.by) ?? "unknown",
    kind: text(needKind),
    resource: text(e.data.resource),
    check: text(e.data.check),
    kit: text(e.data.kit),
    at: e.at,
    reply: replyOf(e.data.reply),
    holder,
  };
}

/** The cause of the blocker of a need. */
export const needCause = (id: number): string => `owner-need.${id}`;

/** What the blockers of the needs say: the holder of each open one, and the ids of closed ones. */
type NeedBlockers = { readonly holders: Map<number, string>; readonly closed: Set<number> };

function needBlockers(store: Store): NeedBlockers {
  const out: NeedBlockers = { holders: new Map(), closed: new Set() };
  for (const b of store.needBlockerStates()) {
    const id = /^owner-need\.(\d+)$/.exec(b.cause)?.[1];
    if (id === undefined) continue;
    if (b.state === "closed") out.closed.add(Number(id));
    else out.holders.set(Number(id), b.owner);
  }
  return out;
}

/** Opens the blocker of a need, held by the holder that `blockerRoute` names. False when it has one. */
function openNeedBlocker(
  store: Store,
  id: number,
  need: { card: string; what: string; project: string | null; kind?: string | null | undefined },
): void {
  const project = need.project ?? store.newestEngineerSession(need.card)?.project ?? null;
  store.openBlocker({
    card: need.card,
    project: project ?? "",
    cause: needCause(id),
    detail: need.what,
    remedy_kind: "none",
    remedy: "",
    recheck: JSON.stringify({ kind: "holder-answer" }),
    kind: "need",
    holder: blockerRoute({ type: "need", needKind: need.kind ?? "", project }),
  });
}

/** Closes the blocker of a need that is met or closed. */
function closeNeedBlocker(store: Store, id: number, fact: string): void {
  for (const b of store.listBlockers())
    if (b.kind === "need" && b.cause === needCause(id)) store.closeBlocker(b.id, fact, "em-answer");
}

/**
 * Gives each unmet need that has no open blocker its blocker, by its route. A need that an older
 * devd stored has none; every later need gets it in `addOwnerNeed`. Returns how many it opened.
 */
export function openMissingNeedBlockers(store: Store): number {
  return store.atomicallyNow(() => {
    const held = needBlockers(store);
    let n = 0;
    for (const need of unmetOwnerNeeds(store)) {
      if (held.holders.has(need.id) || held.closed.has(need.id)) continue;
      openNeedBlocker(store, need.id, need);
      n++;
    }
    return n;
  });
}

/** The open ask blockers that the owner holds: the asks of a registered kind. */
export function ownerListAsks(store: Store): BlockerRow[] {
  return store.listBlockers().filter((b) => b.kind === ASK_BLOCKER && b.owner === "owner");
}

/** The unmet needs that the owner sees: those whose blocker is open and held by `owner`. */
export function ownerListNeeds(store: Store): OwnerNeed[] {
  return unmetOwnerNeeds(store).filter((n) => n.holder === "owner");
}

/** Records a need and returns its id. The blocker of the need opens in the same transaction. */
export function addOwnerNeed(
  store: Store,
  need: {
    card: string;
    what: string;
    env: string | null;
    machine: string;
    project: string | null;
    by: string;
    kind?: string;
    resource?: string;
    check?: string;
    kit?: string;
    reply?: string[];
    /** A spend ask: the USD asked and the name of the cap it is asked under. */
    usd?: number;
    cap?: string;
  },
): number {
  return store.atomicallyNow(() => {
    const id = store.appendEvent(ADDED, { ...need });
    openNeedBlocker(store, id, need);
    return id;
  });
}

const GRANTED = "spend.granted";

/** The UTC day of a time, as `YYYY-MM-DD`. */
const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** The USD granted under `cap` in the UTC day of `now`. The grants are the ledger; spend is not metered. */
function grantedToday(store: Store, cap: string, now: number): number {
  const day = utcDay(now);
  let sum = 0;
  for (const e of store.eventsOfKind(GRANTED)) {
    const { usd } = e.data;
    if (e.data.cap === cap && e.data.day === day && typeof usd === "number") sum += usd;
  }
  return sum;
}

/** What `addSpendNeed` did: the need id, and the grant or the amounts that kept it from being one. */
export type SpendOutcome =
  | { readonly id: number; readonly granted: true; readonly answer: string; readonly line: string }
  | { readonly id: number; readonly granted: false; readonly why: string };

const amount = (n: number): string => String(Math.round(n * 1e6) / 1e6);

/**
 * Records a spend ask. When the cap is in `caps` and the UTC day's grants plus `usd` stay within
 * its `day_usd`, the need, its met event and one `spend.granted` are written in one transaction:
 * of two overlapping asks only the first sees the remaining amount. Else the need is stored
 * unmet, and `why` says the amounts. A grant is never reversed.
 */
export function addSpendNeed(
  store: Store,
  caps: Readonly<Record<string, { day_usd: number; decision: string }>> | undefined,
  need: Parameters<typeof addOwnerNeed>[1] & { usd: number; cap: string },
  now: number,
): SpendOutcome {
  return store.atomicallyNow((): SpendOutcome => {
    const id = addOwnerNeed(store, need);
    const cap = caps !== undefined && Object.hasOwn(caps, need.cap) ? caps[need.cap] : undefined;
    if (cap === undefined)
      return { id, granted: false, why: `no cap named ${need.cap} is recorded` };
    const used = grantedToday(store, need.cap, now);
    if (used + need.usd > cap.day_usd + 1e-9)
      return {
        id,
        granted: false,
        why: `${need.cap} has used ${amount(used)} of ${amount(cap.day_usd)} USD today; ${amount(Math.max(0, cap.day_usd - used))} remains`,
      };
    const answer = `spend granted: ${amount(need.usd)} USD of ${need.cap}, decision ${cap.decision}`;
    store.appendEvent(GRANTED, {
      cap: need.cap,
      usd: need.usd,
      card: need.card,
      day: utcDay(now),
      decision: cap.decision,
      need: id,
    });
    meetOwnerNeed(store, id, "devd", undefined, answer);
    return {
      id,
      granted: true,
      answer,
      line: `granted: ${amount(need.usd)} of ${need.cap}, decision ${cap.decision}`,
    };
  });
}

/** The unmet need of one resource of one kit, shared by every card that lacks it; undefined when none. */
export function kitOwnerNeed(store: Store, kit: string, resource: string): OwnerNeed | undefined {
  return unmetOwnerNeeds(store).find((n) => n.kit === kit && n.resource === resource);
}

/**
 * Records that a need is met. False when the id is no need or the need is met already.
 * `prompt` is the owner prompt the owner's words are in; it is stored in the event.
 */
export function meetOwnerNeed(
  store: Store,
  id: number,
  by: string,
  prompt?: number,
  answer?: string,
): boolean {
  if (!unmetOwnerNeeds(store).some((n) => n.id === id)) return false;
  const need = store.eventsOfKind(ADDED).find((e) => e.id === id);
  store.appendEvent(MET, {
    need: id,
    card: text(need?.data.card),
    by,
    ...(prompt === undefined ? {} : { prompt }),
    ...(answer === undefined ? {} : { answer }),
  });
  closeNeedBlocker(store, id, "the need is met");
  return true;
}

/**
 * Meets a need with the owner's words: the owner prompt `promptId` of session `sessionId`.
 * Gives the refusal text, or null when the need is met. The prompt must be the session's own
 * and written after the need was added. One prompt meets one need; it meets a further need
 * only when its text holds that need's card id or the words `need <id>`.
 */
export function meetOwnerNeedByPrompt(
  store: Store,
  id: number,
  sessionId: string,
  promptId: number,
): string | null {
  // One write transaction: of two overlapping calls only the first finds the prompt unused.
  return store.atomicallyNow(() => {
    const need = unmetOwnerNeeds(store).find((n) => n.id === id);
    if (need === undefined) return `no unmet need ${id}`;
    const prompt = store.getOwnerPrompt(promptId);
    if (prompt === null || prompt.session_id !== sessionId)
      return `no owner prompt ${promptId} in your session`;
    if (prompt.at <= need.at) return `owner prompt ${promptId} was not written after need ${id}`;
    const used = store.eventsOfKind(MET).some((e) => e.data.prompt === promptId);
    if (used && !namesCard(prompt.text, need.card) && !hasWord(prompt.text, `need ${id}`))
      return `owner prompt ${promptId} met another need and names neither ${need.card} nor need ${id}`;
    meetOwnerNeed(store, id, "owner", promptId);
    return null;
  });
}

/** True when `text` holds the whole card id: `ABC-90` does not name `ABC-9`. */
function namesCard(text: string, card: string): boolean {
  const escaped = card.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(text);
}

/** The first line of the text the digest page copies. */
const MY_ANSWERS = /^\s*My answers/;

const CARD_IDS = /\b[A-Z][A-Z0-9]*-\d+\b/g;

/** A card in a request's text: a full key (`ns_TEAM-1`) or a short id. */
const CARD_REFS = /(?<![A-Za-z0-9_-])(?:[a-z0-9][a-z0-9-]*_)?[A-Z][A-Z0-9]*-\d+(?![A-Za-z0-9_-])/g;

/** True when `text` holds `word` as a whole word, case ignored. */
function hasWord(text: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "i").test(text);
}

/**
 * Closes the owner's needs and open requests that the owner's words answer. The one rule for every
 * route the owner's text takes. The cards are those the text names, plus `subject` (the card of
 * the message a chat reply answers). A card with one unmet need has it met; a card with two or more
 * is left as it is and `onMany` gets the list. With `requireReplyWord`, a need is met only when the
 * text also holds one of its reply words; a text that only mentions a card meets nothing. The same
 * text closes each open owner request whose `card_id` it names, and the sender gets the text.
 */
export function answerNeedsFromOwnerText(
  store: Store,
  text: string,
  opts: {
    readonly requireReplyWord?: boolean;
    readonly subject?: string | null | undefined;
  } = {},
): void {
  // A pasted `My answers` text names several requests: a word of one answer must not answer another.
  if (MY_ANSWERS.test(text)) return;
  const cards = new Set(text.match(CARD_IDS) ?? []);
  if (opts.subject != null) cards.add(opts.subject);
  for (const card of cards) answerCard(store, text, card, opts.requireReplyWord === true);
}

/** The answer of `text` to one card: meet its single need, or report several, and close its requests. */
function answerCard(store: Store, text: string, card: string, strict: boolean): void {
  const all = cardOwnerNeeds(store, card);
  const words = new Set([...DEFAULT_REPLY_WORDS, ...all.flatMap((n) => replyWordsOf(n))]);
  // With a reply word required, text that only mentions the card is not an answer.
  if (strict && !(namesCard(text, card) && [...words].some((w) => hasWord(text, w)))) return;
  const [need] = all;
  if (all.length > 1) {
    // Two or more unmet needs of a card: none is met, whatever the words, and the owner gets the list.
    store.addDevdMessage({
      kind: "owner-need-unmet",
      type: "message",
      from: "poll",
      to: "owner",
      text: `${card} has ${all.length} unmet needs; none is met. Need ids: ${all.map((n) => n.id).join(", ")}`,
    });
  } else if (need !== undefined && (!strict || replyWordsOf(need).some((w) => hasWord(text, w)))) {
    meetOwnerNeed(store, need.id, "owner");
  }
  if (strict) closeOwnerRequests(store, text, card);
}

/** Closes each open owner request of `card`, and sends its sender the text. */
function closeOwnerRequests(store: Store, text: string, card: string): void {
  for (const m of store.openOwnerMessages()) {
    if (m.card_id !== card) continue;
    const closed = store.closeOwnerMessage(m.id);
    if (typeof closed !== "string")
      store.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: closed.from_addr,
        text,
      });
  }
}

/** The unmet needs among `events`, oldest first, with the holder of each one's blocker. */
function unmetOf(events: readonly EventRow[], blockers: NeedBlockers): OwnerNeed[] {
  const ended = new Set(events.filter((e) => ENDS.has(e.kind)).map((e) => e.data.need));
  // A need whose blocker closed is ended: the card ended, or its holder answered.
  return events
    .filter((e) => e.kind === ADDED && !ended.has(e.id) && !blockers.closed.has(e.id))
    .map((e) => needOf(e, blockers.holders.get(e.id) ?? null))
    .filter((n): n is OwnerNeed => n !== null);
}

/** The needs not met yet, oldest first. */
export function unmetOwnerNeeds(store: Store): OwnerNeed[] {
  return unmetOf(store.eventsOfKind(ADDED, MET, CLOSED), needBlockers(store));
}

/** The unmet needs of one card, oldest first. A keyed read: only the card's own events. */
export function cardOwnerNeeds(store: Store, card: string): OwnerNeed[] {
  const events = store.ownerNeedEventsOfCard(card);
  // A card with no added need has no unmet need: the blocker table is not read for it.
  if (!events.some((e) => e.kind === ADDED)) return [];
  return unmetOf(events, needBlockers(store));
}

/** The ids of the needs the tick has told the EM about. */
export function toldEmNeedIds(store: Store): Set<number> {
  return new Set(
    store
      .eventsOfKind(TOLD_EM)
      .map((e) => e.data.need)
      .filter((n): n is number => typeof n === "number"),
  );
}

/** Records that the EM was told about a need. */
export function markNeedToldEm(store: Store, need: OwnerNeed): void {
  store.appendEvent(TOLD_EM, { need: need.id, card: need.card });
}

/**
 * Closes an unmet need without meeting it: its card is finished or the EM showed it moot. With
 * `withdrawn`, the event is marked as the withdrawal of the card's tech lead `by`. It is stored
 * as a close, never as `owner_need.met`: no grant follows it.
 */
export function closeOwnerNeed(
  store: Store,
  id: number,
  by: string,
  reason: string,
  withdrawn = false,
): boolean {
  return store.atomicallyNow(() => {
    const need = unmetOwnerNeeds(store).find((n) => n.id === id);
    if (need === undefined) return false;
    store.appendEvent(CLOSED, {
      need: id,
      card: need.card,
      by,
      reason,
      ...(withdrawn ? { withdrawn: true } : {}),
    });
    closeNeedBlocker(store, id, `the need is closed: ${reason}`);
    return true;
  });
}

/** A need that a tech lead withdrew, with its reason. */
export type Withdrawal = {
  readonly need: OwnerNeed;
  readonly by: string;
  readonly reason: string;
  readonly at: number;
};

/** The withdrawals made after `since`, oldest first. */
export function withdrawalsSince(store: Store, since: number): Withdrawal[] {
  const added = new Map(store.eventsOfKind(ADDED).map((e) => [e.id, e]));
  const out: Withdrawal[] = [];
  for (const e of store.eventsOfKind({ since }, CLOSED)) {
    if (e.at <= since || e.data.withdrawn !== true) continue;
    const row = typeof e.data.need === "number" ? added.get(e.data.need) : undefined;
    const need = row === undefined ? null : needOf(row);
    if (need !== null)
      out.push({
        need,
        by: text(e.data.by) ?? "unknown",
        reason: text(e.data.reason) ?? "no reason given",
        at: e.at,
      });
  }
  return out;
}

/** The reason stored when a need closes because its card is Done or Canceled. */
const CARD_CLOSED_REASON = "card closed";

/**
 * Closes each unmet need whose card is Done or Canceled in the tracker cache. The connection
 * is the one of the need's project, else the project of the card's Engineer. When none is
 * known, the card id must be finished on every connection that holds it: an open card never
 * loses its need.
 */
export function closeNeedsOfFinishedCards(
  store: Store,
  config: Pick<Config, "connections" | "projects">,
): number {
  let n = 0;
  for (const need of needsOfFinishedCards(store, config))
    if (closeOwnerNeed(store, need.id, "devd", CARD_CLOSED_REASON)) n++;
  return n;
}

/**
 * The one finish rule: true when the card has tracker rows and all of them, in the connection
 * of `project` (else of the project of its newest non-verifier `eng:<card>` session, else every
 * connection that holds the id), are in the connection's done or canceled state.
 */
export function cardFinished(
  store: Store,
  config: Pick<Config, "connections" | "projects">,
  card: string,
  project: string | null | undefined,
): boolean {
  const key = parseCardKey(card);
  if (key !== null && key.namespace !== UNRESOLVED_NAMESPACE) {
    // A full key names its own connection by namespace: only a row of that connection counts.
    const stageOfKey = store.cardStage(card);
    const held = store
      .trackerCardRowsById(key.id)
      .some((r) => r.linear_id === key.id && namespaceOf(config, r.connection) === key.namespace);
    return held && (stageOfKey === "done" || stageOfKey === "canceled");
  }
  const named =
    project ?? store.sessionsNamed(`eng:${card}`).findLast((r) => r.verifier !== true)?.project;
  const connection = named == null ? undefined : config.projects?.[named]?.connection;
  const own = store
    .trackerCardRowsById(card)
    .filter(
      (r) => r.linear_id === card && (connection === undefined || r.connection === connection),
    );
  const stage = store.cardStage(card);
  return own.length > 0 && (stage === "done" || stage === "canceled");
}

/** The unmet needs whose card is Done or Canceled, by the rule of `closeNeedsOfFinishedCards`. Writes nothing. */
export function needsOfFinishedCards(
  store: Store,
  config: Pick<Config, "connections" | "projects">,
): OwnerNeed[] {
  return unmetOwnerNeeds(store).filter((need) =>
    cardFinished(store, config, need.card, need.project),
  );
}

/** The cards a request names: its `card_id`, else the card ids in its text. */
function requestCards(m: MessageRow): string[] {
  return m.card_id != null ? [m.card_id] : [...new Set(m.text.match(CARD_REFS) ?? [])];
}

/** True when the request names one or more cards and all of them are finished. */
export function requestFinished(
  store: Store,
  config: Pick<Config, "connections" | "projects">,
  m: MessageRow,
): boolean {
  const cards = requestCards(m);
  return cards.length > 0 && cards.every((c) => cardFinished(store, config, c, null));
}

/** The open owner requests that name one or more cards, all finished. Writes nothing. */
export function finishedOwnerRequests(
  store: Store,
  config: Pick<Config, "connections" | "projects">,
): MessageRow[] {
  return store.openOwnerMessages().filter((m) => requestFinished(store, config, m));
}

/** The reason a session gets when a need stops it. */
export const waitingOnOwner = (need: OwnerNeed): string => `waiting on owner: ${need.what}`;

/** The cards with a need that ended and was not yet settled by the tick, with the settle key. */
export type MetNeed = {
  readonly need: OwnerNeed;
  readonly metAt: number;
  /** The answer stored with the met event (a spend grant), else null. */
  readonly answer: string | null;
  /** The reason stored when the EM closed the need; null for a need that was met. */
  readonly closedReason: string | null;
  /** True when a tech lead withdrew the need: not a yes of the owner. */
  readonly withdrawn: boolean;
};

type End = { at: number; answer: string | null; reason: string | null; withdrawn: boolean };

/** True when the card's Engineer was started or resumed after `at`. */
function engineerActiveAfter(store: Store, card: string, at: number): boolean {
  return store
    .sessionsNamed(engineerName(storedKey(card)))
    .some((r) => r.verifier !== true && Math.max(r.started_at, r.resumed_at ?? 0) > at);
}

/** True when a closed need still resumes its Engineer: the card is open, in scope, and idle since the close. */
function closedNeedCounts(store: Store, card: string, closedAt: number): boolean {
  const stage = store.cardStage(card);
  if (stage === "done" || stage === "canceled") return false;
  return store.inScope(card) && !engineerActiveAfter(store, card, closedAt);
}

/** How each need ended: met first, else closed. */
function endsOf(events: readonly EventRow[]): Map<unknown, End> {
  const ended = new Map<unknown, End>();
  for (const e of events) {
    if (e.kind === MET)
      ended.set(e.data.need, {
        at: e.at,
        answer: text(e.data.answer),
        reason: null,
        withdrawn: false,
      });
    else if (e.kind === CLOSED && !ended.has(e.data.need))
      ended.set(e.data.need, {
        at: e.at,
        answer: null,
        reason: text(e.data.reason) ?? "no reason given",
        withdrawn: e.data.withdrawn === true,
      });
  }
  return ended;
}

/**
 * The needs that ended and are not settled yet: no `owner_need.settled` event names them. A met
 * need always counts. A closed need counts unless its card is Done or Canceled, outside the
 * scope of the store, or its Engineer was started or resumed after the close.
 */
export function unsettledMetNeeds(store: Store): MetNeed[] {
  const events = store.eventsOfKind(ADDED, MET, CLOSED, "owner_need.settled");
  const settled = new Set(
    events.filter((e) => e.kind === "owner_need.settled").map((e) => e.data.need),
  );
  const ended = endsOf(events);
  const out: MetNeed[] = [];
  for (const e of events) {
    const end = ended.get(e.id);
    const need = e.kind === ADDED && !settled.has(e.id) ? needOf(e) : null;
    if (need === null || end === undefined) continue;
    if (end.reason !== null && !closedNeedCounts(store, need.card, end.at)) continue;
    out.push({
      need,
      metAt: end.at,
      answer: end.answer,
      closedReason: end.reason,
      withdrawn: end.withdrawn,
    });
  }
  return out;
}

/** The value of `name` in the text of a credentials file, or null. Same line format as `engineer.env`. */
function credentialValue(fileText: string, name: string): string | null {
  let found: string | null = null;
  for (const raw of fileText.split("\n")) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq > 0 && line.slice(0, eq) === name) found = line.slice(eq + 1);
  }
  return found === null || found === "" ? null : found;
}

/**
 * True when `name` is set in the credentials file of this machine: `~/.devd/engineer.env`,
 * the file devd gives to Engineer sessions. A machine other than this one cannot be read from
 * here, so its need is met by `devd owner-need met`.
 */
export function credentialIsSet(
  name: string,
  env: Readonly<Record<string, string | undefined>>,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): boolean {
  const home = env.HOME;
  if (home === undefined || home === "") return false;
  try {
    return credentialValue(read(join(home, ".devd", "engineer.env")), name) !== null;
  } catch {
    return false;
  }
}
