import type { Clock } from "../core/clock.ts";
import {
  askEscalateMinutes,
  type Config,
  standInAddresses,
  startWithoutTl,
} from "../core/config.ts";
import { escalationsFold } from "../core/folds/escalations.ts";
import type { MessageKind } from "../core/message-kinds.ts";
import { classOf, handlerOf, KIND_ROUTE } from "../core/message-routes.ts";
import { noticeOwnerOfOpenDecisions } from "../core/open-decision-notice.ts";
import type { FollowupRow, MessageRow, Store } from "../core/store.ts";
import { outsideDone } from "../flow/acceptance.ts";
import {
  type CardError,
  describeCardError,
  listBacklog,
  listCards,
  type OpenConnection,
  openConnection,
} from "../trackers/cards.ts";
import type { TrackerFactory } from "../trackers/tracker.ts";

/** A tell that could not be stored. The card has no row, so the next poll tries it again. */
type FailedTell = { readonly card: string; readonly detail: string };

/** What the follow-up step of one project did. */
type FollowupReport = {
  readonly told: number;
  readonly ownerTold: number;
  readonly failed: readonly FailedTell[];
};

type ProjectReport =
  | {
      readonly project: string;
      readonly kind: "read";
      readonly told: number;
      readonly failedTells: readonly FailedTell[];
      readonly followups: FollowupReport;
    }
  | {
      readonly project: string;
      readonly kind: "unreadable";
      readonly error: CardError;
      readonly followups: FollowupReport;
    };

/** A follow-up still open this long after the tech lead was told goes to the owner. */
export const FOLLOWUP_OWNER_AFTER_MS = 24 * 60 * 60 * 1000;

export type PollReport = { readonly projects: readonly ProjectReport[] };

export type PollDeps = {
  readonly store: Store;
  readonly clock: Clock;
  readonly config: Config;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly tracker: TrackerFactory;
  readonly notifyReminders?: (ids: readonly number[]) => Promise<void>;
};

/**
 * One poll pass. For each project with a tracker connection, stores one `tell` to its
 * tech lead for every ready card that has no row yet. It only writes to the store: it
 * starts no session and makes no model call, so a tell waits for the session to read it.
 * A project the tracker cannot be read for gives one owner message per outage.
 */
export async function pollOnce(deps: PollDeps): Promise<PollReport> {
  const projects: ProjectReport[] = [];
  escalateAsks(deps);
  try {
    const reminders = deps.store.remindUnansweredEm(deps.config.blocked?.after_min ?? 10);
    await deps.notifyReminders?.(reminders);
  } catch {
    // The transaction rolls back on a write failure; later polls retry without blocking other work.
  }
  for (const [project, entry] of Object.entries(deps.config.projects ?? {})) {
    if (entry.connection === undefined) continue;
    const followups = pollFollowups(deps, project, entry.connection);
    projects.push(await pollProject(deps, project, followups));
  }
  return { projects };
}

/** The next level up for an ask to a level, and the config key of the wait. */
function hopOf(to: string): { readonly next: string; readonly key: "tl" | "em" | "lead" } | null {
  if (to.startsWith("tl:")) return { next: "em", key: "tl" };
  if (to === "em") return { next: "lead", key: "em" };
  if (to === "lead") return { next: "owner", key: "lead" };
  // With the operator split on, ops stands in the place of em and waits as long.
  if (to === "ops") return { next: "owner", key: "em" };
  return null;
}

const MINUTE_MS = 60_000;

type Chain = {
  readonly answers: Map<number, MessageRow>;
  /** Ask id to the id of the ask it was escalated from. */
  readonly parentOf: Map<number, number>;
  readonly escalatedTo: Set<string>;
};

function chainOf(store: Store, messages: readonly MessageRow[]): Chain {
  const answers = new Map<number, MessageRow>();
  const byId = new Map(messages.map((m) => [m.id, m]));
  for (const m of messages) {
    if (m.reply_to === null || m.type !== "message" || answers.has(m.reply_to)) continue;
    const ask = byId.get(m.reply_to);
    if (ask?.type === "ask" && m.to_addr === ask.from_addr) answers.set(m.reply_to, m);
  }
  const { parentOf, escalatedTo } = store.fold(escalationsFold);
  return { answers, parentOf, escalatedTo };
}

/** Copies the answer of each escalated ask to the ask it came from. Newest first, so one pass climbs the chain. */
function answerKind(kind: MessageKind | null | undefined): MessageKind {
  return kind === null || kind === undefined || KIND_ROUTE[kind].handler === "none"
    ? "session-answer"
    : kind;
}

function copyAnswers(store: Store, chain: Chain): void {
  const { answers, parentOf } = chain;
  for (const [child, parent] of [...parentOf].sort((a, b) => b[0] - a[0])) {
    const answer = answers.get(child);
    if (answer === undefined || answers.has(parent)) continue;
    try {
      const original = store.getMessage(parent);
      if (original === null) continue;
      // The chain holds only asks to levels in the config. An ask to a level that has left
      // the config is outside it, so its stored answer is read here; else every poll copies again.
      const stored = store
        .answersToMany([parent])
        .find((m) => m.type === "message" && m.to_addr === original.from_addr);
      if (stored !== undefined) {
        answers.set(parent, stored);
        continue;
      }
      const id = store.addMessage({
        type: "message",
        from: original.to_addr,
        to: original.from_addr,
        text: answer.text,
        reply_to: parent,
        // A generated answer keeps its kind. A record is never a reply, so a copy of one, of an
        // old row with no kind, or of a session's answer is a `session-answer`.
        kind: answerKind(answer.message_kind),
      });
      answers.set(parent, store.getMessage(id) ?? answer);
    } catch {
      // The next poll tries again.
    }
  }
}

/** True when an ask the given ask was escalated from, at any distance, has an answer. */
function ancestorAnswered(chain: Chain, id: number): boolean {
  for (let up = chain.parentOf.get(id); up !== undefined; up = chain.parentOf.get(up))
    if (chain.answers.has(up)) return true;
  return false;
}

const CARD_IN_TEXT = /\b[A-Z][A-Z0-9]*-\d+\b/g;
/**
 * The card an ask is about: its Engineer sender's card, whether the sender is `eng:<card>` or
 * an Engineer's session id, else the one card its text names. Two cards in the text are
 * ambiguous: none.
 */
function cardOfOne(store: Store, ask: MessageRow): string | null {
  if (ask.from_addr.startsWith("eng:")) return ask.from_addr.slice(4);
  const sender = store.getSession(ask.from_addr);
  if (sender?.role === "engineer" && sender.card_id !== null) return sender.card_id;
  const named = new Set(ask.text.match(CARD_IN_TEXT));
  return named.size === 1 ? ([...named][0] ?? null) : null;
}

/** The first ask of the chain the given one belongs to: the ask itself when it was not escalated. */
function rootOf(store: Store, chain: Chain, ask: MessageRow): MessageRow {
  let root = ask;
  for (let up = chain.parentOf.get(root.id); up !== undefined; up = chain.parentOf.get(root.id)) {
    const parent = store.getMessage(up);
    if (parent === null) break;
    root = parent;
  }
  return root;
}

/** The subject card of the first ask of the chain. */
function cardOfAsk(store: Store, chain: Chain, ask: MessageRow): string | null {
  return cardOfOne(store, rootOf(store, chain, ask));
}

/** The card facts one poll reads. Each read happens once per poll, and only when an ask needs it. */
type CardFacts = {
  isDone(card: string): boolean;
  /** The card landed after the ask, or its cap was raised after the ask with no newer block. */
  resolved(card: string, ask: MessageRow): boolean;
  status(card: string): string;
};

/**
 * True when the ask reported a block that a resume has cleared. `devd stuck` stores the ask as
 * the block reason plus one `Card: ...; project: ...` line, then blocks: the block is the
 * session's later `card.blocked` whose reason is the whole ask text before that line. Event ids
 * give the order, not times.
 */
/** The last line of an ask that `devd stuck` stored. */
const STUCK_CARD_LINE = /\nCard: [^\n]*; project: [^\n]*$/;

function blockCleared(store: Store, ask: MessageRow): boolean {
  const sent = store.eventWhere("ask.sent", { ask: ask.id }, "oldest");
  if (sent === null || typeof sent.data.session !== "string") return false;
  const line = STUCK_CARD_LINE.exec(ask.text);
  if (line === null) return false;
  const reason = ask.text.slice(0, line.index);
  if (reason === "") return false;
  const events = store.sessionEvents(sent.data.session);
  const blocked = events.find(
    (e) => e.kind === "card.blocked" && e.id > sent.id && e.data.reason === reason,
  );
  return (
    blocked !== undefined && events.some((e) => e.kind === "card.unblocked" && e.id > blocked.id)
  );
}

function cardFactsOf(deps: PollDeps): CardFacts {
  const { store } = deps;
  let done: Map<string, string> | undefined;
  let trees: Map<string, string> | undefined;
  return {
    // Only the tracker's done state counts, and only when devd's own record accepts the
    // landing: a tracker Done of a landed card whose check does not hold is not done.
    isDone(card) {
      done ??= new Map(store.trackerCardsAt("done").map((r) => [r.linear_id, r.connection]));
      const connection = done.get(card);
      return connection !== undefined && !outsideDone(store, card, connection);
    },
    resolved(card, ask) {
      // A landing settles only an ask sent before it: a repair after a landing asks again.
      const landed = store.landingTime(card);
      if (landed !== null && landed >= ask.created_at) return true;
      const events = store.cardEventsOfKind(card, "review.cap-raised", "card.blocked");
      const raised = events.findLast((e) => e.kind === "review.cap-raised");
      const blocked = events.findLast((e) => e.kind === "card.blocked");
      return (
        raised !== undefined &&
        raised.at >= ask.created_at &&
        (blocked === undefined || blocked.id < raised.id)
      );
    },
    status(card) {
      trees ??= new Map(
        store
          .listVerifications()
          .sort((x, y) => x.verified_at - y.verified_at)
          .map((v) => [v.card_id, v.tree_id]),
      );
      const verdict = store.latestReviewVerdictForCard(card)?.verdict;
      return ` (card ${card}, verdict: ${verdict ?? "unknown"}, tree: ${trees.get(card) ?? "unknown"})`;
    },
  };
}

/** True when an answer or the card's state ends the ask: done, landed, cap raised, or block cleared. */
function settledBy(
  store: Store,
  chain: Chain,
  facts: CardFacts,
  ask: MessageRow,
  card: string | null,
): boolean {
  if (chain.answers.has(ask.id)) return true;
  // The first ask of the chain reported the block; its escalations end with it.
  if (blockCleared(store, rootOf(store, chain, ask))) return true;
  return card !== null && (facts.isDone(card) || facts.resolved(card, ask));
}

/** Records that an ask needs no more escalation, and closes it. */
function settle(store: Store, settled: Set<number>, ask: MessageRow): void {
  try {
    store.settleAsk(ask.id);
    settled.add(ask.id);
  } catch {
    // The next poll tries again.
  }
}

/** Stores the escalated ask and its event in one transaction; nothing is kept if either throws. */
function storeEscalation(
  store: Store,
  ask: MessageRow,
  next: string,
  text: string,
  messageClass: string | null | undefined,
): void {
  try {
    store.atomically(() => {
      const id = store.addDevdMessage({
        kind: "ask-escalated",
        type: "ask",
        from: ask.to_addr,
        to: next,
        text: `escalated from ask ${ask.id}, unanswered: ${text}`,
        escalated_from: ask.id,
        ...(messageClass === null || messageClass === undefined
          ? {}
          : { message_class: messageClass }),
        ...(next === "owner" ? { class: "BLOCKED", owner_must_clear: true } : {}),
      });
      store.appendEvent("ask.escalated", { message: ask.id, level: next, ask: id });
    });
  } catch {
    // Nothing was stored; the next poll tries again.
  }
}

/**
 * With the operator split on, an ask at em or lead is the owner's only when its first ask names
 * a handler of em: the table decides, not the kind `ask-escalated`. Any other ask at em goes to
 * its handler (ops), or is closed when there is none. Returns true when the ask must not hop.
 */
function routedElsewhere(store: Store, chain: Chain, ask: MessageRow): boolean {
  if (!store.operatorOn || (ask.to_addr !== "em" && ask.to_addr !== "lead")) return false;
  const handler = handlerOf(rootOf(store, chain, ask));
  if (handler === "em") return false;
  try {
    if (handler === "none") store.settleAsk(ask.id);
    else if (handler === "ops") store.moveAskToOps(ask.id);
  } catch {
    // The next poll tries again.
  }
  return true;
}

/** True when an unsettled ask has waited long enough for its next level and nobody answered above it. */
function dueForHop(deps: PollDeps, chain: Chain, ask: MessageRow, now: number): boolean {
  // An ask to the owner is never sent on; the tick takes its default instead.
  const hop = ask.to_addr === "owner" ? null : hopOf(ask.to_addr);
  // `em` already holds an ask to a stand-in address; the chief of staff asks the owner itself.
  if (hop !== null && standInAddresses(deps.config).includes(ask.to_addr)) return false;
  if (hop === null || chain.escalatedTo.has(`${ask.id}:${hop.next}`)) return false;
  if (now - ask.created_at < askEscalateMinutes(deps.config, hop.key) * MINUTE_MS) return false;
  return !ancestorAnswered(chain, ask.id);
}

/** Sends the ask one level up with the card's current verdict and tree id. */
function escalateOne(
  store: Store,
  chain: Chain,
  ask: MessageRow,
  card: string | null,
  facts: CardFacts,
): void {
  const hop = hopOf(ask.to_addr);
  if (hop === null) return;
  const root = rootOf(store, chain, ask);
  storeEscalation(
    store,
    ask,
    hop.next,
    root.text + (card === null ? "" : facts.status(card)),
    classOf(root),
  );
}

/**
 * Closes the asks that are answered, settled, or whose sender is gone, asks one level up for
 * each open ask that nobody answered in time, once per level, and copies the answer of an
 * escalated ask to the ask it came from. A closed ask is never escalated. It reads the store
 * on each pass and keeps nothing between passes. A store that cannot be read is tried again
 * next poll.
 */
function escalateAsks(deps: PollDeps): void {
  const { store, clock, config } = deps;
  try {
    store.closeAsks();
    const levels = [
      ...Object.keys(config.projects ?? {}).map((p) => `tl:${p}`),
      "em",
      "lead",
      "ops",
    ];
    const levelAddrs = [...levels, ...levels.map((a) => `auto:${a}`)];
    const asks = store.asksOf(levelAddrs);
    const askIds = asks.map((m) => m.id);
    const replies = store.answersToMany(askIds);
    // A reply to or from a level wins over one from elsewhere; chainOf keeps the first it sees
    // for each ask, so the level-side replies (in id order) go before the rest (in id order).
    const isLevelSide = (m: MessageRow): boolean =>
      levelAddrs.includes(m.to_addr) || levelAddrs.includes(m.from_addr);
    const chain = chainOf(store, [
      ...asks,
      ...replies.filter(isLevelSide),
      ...replies.filter((m) => !isLevelSide(m)),
    ]);
    copyAnswers(store, chain);
    store.closeAsks();
    const facts = cardFactsOf(deps);
    // Every settled ask is closed, so the closed set holds the settled ones too.
    const settled = store.closedAsksAmong(askIds);
    for (const ask of asks) {
      if (settled.has(ask.id)) continue;
      const card = cardOfAsk(store, chain, ask);
      if (settledBy(store, chain, facts, ask, card)) settle(store, settled, ask);
      else if (routedElsewhere(store, chain, ask)) continue;
      else if (dueForHop(deps, chain, ask, clock.now()))
        escalateOne(store, chain, ask, card, facts);
    }
  } catch {
    // The store could not be read; the next poll tries again.
  }
}

/** Tells the tech lead of the given follow-ups in one message. A line that cannot be built is reported and left out. */
function tellFollowups(
  store: Store,
  project: string,
  connection: string,
  toTell: readonly FollowupRow[],
  failed: FailedTell[],
): number {
  const lines: { id: number; line: string }[] = [];
  for (const f of toTell) {
    try {
      const last = store
        .cardEvents(f.card_id)
        .filter((e) => e.kind === "card.done" || e.kind === "card.blocked")
        .at(-1);
      // A card with neither event got here by its stored pmv verdict: it has landed.
      const state =
        last === undefined ? "landed" : last.kind === "card.blocked" ? "blocked" : "done";
      const line =
        `follow-up ${f.id} on card ${f.card_id} (card is ${state}): ${f.text}. ` +
        `End it with devd followup drop ${f.id} --reason <text>, or file it as a card.`;
      lines.push({ id: f.id, line });
    } catch (e) {
      failed.push({
        card: `follow-up ${f.id}`,
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  }
  if (lines.length === 0) return 0;
  try {
    return store.recordFollowupTellDigest(project, lines);
  } catch (e) {
    failed.push({
      card: `follow-ups of ${connection}`,
      detail: e instanceof Error ? e.message : String(e),
    });
    return 0;
  }
}

/**
 * Tells the tech lead once about each open follow-up of a finished card, then tells the
 * owner once about each that is still open 24 hours after that. It reads only the store.
 * A follow-up that throws is reported and the next one goes on.
 */
function pollFollowups(deps: PollDeps, project: string, connection: string): FollowupReport {
  const { store } = deps;
  let told = 0;
  let ownerTold = 0;
  const failed: FailedTell[] = [];
  const fail = (id: number, e: unknown): void => {
    failed.push({
      card: `follow-up ${id}`,
      detail: e instanceof Error ? e.message : String(e),
    });
  };
  const toTell = (() => {
    try {
      return store.followupsToTell(connection);
    } catch (e) {
      failed.push({
        card: `follow-ups of ${connection}`,
        detail: e instanceof Error ? e.message : String(e),
      });
      return [];
    }
  })();
  told += tellFollowups(store, project, connection, toTell, failed);
  const due = (() => {
    try {
      return store.followupsDueForOwner(connection, FOLLOWUP_OWNER_AFTER_MS);
    } catch (e) {
      failed.push({
        card: `follow-ups of ${connection}`,
        detail: e instanceof Error ? e.message : String(e),
      });
      return [];
    }
  })();
  for (const f of due) {
    try {
      const text = `follow-up ${f.id} of project ${project} on card ${f.card_id} has been open for 24 hours since the tech lead was told: ${f.text}`;
      if (store.recordFollowupOwnerTell(project, f.id, text)) ownerTold += 1;
    } catch (e) {
      fail(f.id, e);
    }
  }
  return { told, ownerTold, failed };
}

/** Tells the owner of the open owner decisions in the saved text of every backlog card. */
async function tellOpenOwnerDecisions(
  deps: PollDeps,
  open: OpenConnection,
  failed: FailedTell[],
): Promise<void> {
  const { store, clock } = deps;
  const backlog = await listBacklog({ store, clock }, open);
  if (!backlog.ok) {
    // A team with no backlog state has no backlog cards to notice.
    if (backlog.error.kind === "unknown-state" && backlog.error.backlog === true) return;
    failed.push({ card: "backlog", detail: describeCardError(backlog.error) });
    return;
  }
  // The saved text, not a tracker read per card: card create, edit and review save it.
  const texts = backlog.value.flatMap((card) => {
    const saved = store.getCardText(card.id, card.connection);
    return saved === null
      ? []
      : [{ id: card.id, milestone: card.milestone, description: saved.description }];
  });
  try {
    noticeOwnerOfOpenDecisions(store, texts);
  } catch (e) {
    failed.push({ card: "backlog", detail: e instanceof Error ? e.message : String(e) });
  }
}

async function pollProject(
  deps: PollDeps,
  project: string,
  followups: FollowupReport,
): Promise<ProjectReport> {
  const { store, clock } = deps;
  const open = openConnection(deps.config, project, deps.env, deps.tracker);
  const cards = open.ok ? await listCards({ store, clock }, open.value, true) : open;
  if (!cards.ok) {
    store.openOutage(
      project,
      `cannot read the ready cards of project ${project}: ${describeCardError(cards.error)}`,
    );
    return { project, kind: "unreadable", error: cards.error, followups };
  }
  store.clearOutage(project);
  const told = new Set(store.toldReadyCards(project));
  let count = 0;
  const failedTells: FailedTell[] = [];
  // With `start_without_tl` devd starts the ready card itself, so the lead has nothing to read.
  const quiet = startWithoutTl(deps.config, project);
  for (const card of cards.value) {
    if (told.has(card.id) || quiet) continue;
    try {
      store.recordReadyTell(
        project,
        card.id,
        `card ${card.id} is ready: ${card.title} (${card.url})`,
      );
      count += 1;
    } catch (e) {
      failedTells.push({ card: card.id, detail: e instanceof Error ? e.message : String(e) });
    }
  }
  store.forgetReadyTells(
    project,
    cards.value.map((c) => c.id),
  );
  if (open.ok) await tellOpenOwnerDecisions(deps, open.value, failedTells);
  return { project, kind: "read", told: count, failedTells, followups };
}
