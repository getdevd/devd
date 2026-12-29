import { blockerRoute } from "../core/blocker-route.ts";
import { bareIdCompat } from "../core/card-namespaces.ts";
import type { CardStage } from "../core/card-stage.ts";
import type { Config } from "../core/config.ts";
import { parseCardKey, trackerId, trackerIdOf, trackerIdSafe } from "../core/ids.ts";
import { unmetOwnerNeeds } from "../core/owner-need.ts";
import type { Refusal, Remedy } from "../core/refusal.ts";
import {
  BLOCKER_DEADLINE_MS,
  BLOCKER_MAX_EM,
  type BlockerKind,
  type BlockerRow,
  type EventRow,
  type Store,
} from "../core/store.ts";
import { focusRefusal, type OpenConnection, readCard } from "../trackers/cards.ts";
import type { Tracker } from "../trackers/tracker.ts";
import { activeParks } from "./park.ts";

/** The passes in a row with one card error that open a blocker. */
export const FAILURE_PASSES = 3;
/** The real minutes with no stage change and no session progress that open a stall blocker. */
const STALL_MINUTES = 60;
const STALL_MS = STALL_MINUTES * 60_000;
/** The event that records when a stall mark first stood for a card. */
const STALL_MARK = "tick.stall-mark";
/** The step name of a pass that finds a card with no progress. */
const STALL_STAGE = "stall";

export { BlockerCheck } from "../core/blocker-check.ts";

import { BlockerCheck } from "../core/blocker-check.ts";

/** What a producer gives to open a blocker. */
export type BlockerSpec = {
  readonly card: string;
  readonly project: string;
  readonly cause: string;
  readonly detail: string;
  readonly remedy: Remedy | SelfRemedy;
  readonly check: BlockerCheck;
  /** What the blocker is; `card` when not given. */
  readonly kind?: BlockerKind;
  /** The first holder; the route of a card blocker (the TL of the project) when not given. */
  readonly holder?: string;
  /** True when a closed blocker of the same text never suppresses this one: its caller moved the card. */
  readonly again?: true;
};

/** A remedy that a named actor applies: its text says who must do what. */
type SelfRemedy = { readonly kind: "self"; readonly text: string };

const remedyText = (r: Remedy | SelfRemedy): string => ("text" in r ? r.text : "");

/** True when a verifier session filed the card: its blockers are fixtures that wake no TL. */
function filedByVerifier(store: Store, card: string): boolean {
  // The card commands store the tracker id; a blocker names the card by its key.
  const created = [card, trackerIdOf(card)].flatMap((c) =>
    store.cardEventsOfKind(c, "card.created"),
  );
  return created.some((e) => {
    if (e.data.actor === "verifier") return true;
    const session = e.data.session;
    return typeof session === "string" && store.getSession(session)?.verifier === true;
  });
}

/** The detail of a failure blocker with its generated streak count left out; the error text stays. */
const withoutStreak = (detail: string): string =>
  detail.replace(/^(\S+ failed for \S+) on \d+ passes in a row: /, "$1: ");

/** The closing fact of a spec-review blocker that a park closed. */
export const PARKED_CLOSING_FACT = "card is parked";

/**
 * The newest closed blocker with the card, cause and detail of `spec` when nothing about the card
 * changed since it closed: the card text revision and the newest Engineer session id equal the
 * ones that the close stored in its event. Null when no such blocker exists, an open one exists
 * (the store returns it), or an identity cannot be read: a failed read never suppresses.
 */
function repeatOfClosed(store: Store, spec: BlockerSpec): BlockerRow | null {
  try {
    const closed = store
      .listBlockers({ card: spec.card, all: true })
      .filter(
        (b) =>
          b.state === "closed" &&
          b.closed_at !== null &&
          // A park closed it, not a fix: a repeat after the unpark is a new blocker.
          b.closing_fact !== PARKED_CLOSING_FACT &&
          b.cause === spec.cause &&
          withoutStreak(b.detail) === withoutStreak(spec.detail),
      )
      .at(-1);
    if (closed === undefined || closed.closed_at === null) return null;
    const open = store
      .listBlockers({ card: spec.card })
      .some((b) => b.cause === spec.cause && b.state !== "closed");
    if (open) return null;
    // The identity stored at the close against the identity now; a part that is missing or
    // unreadable never suppresses.
    const at = store
      .cardEventsOfKind(spec.card, "blocker.closed")
      .find((e) => e.data.blocker === closed.id);
    const rev = store.cardState(spec.card)?.text_rev;
    const session = store.newestEngineerSession(spec.card)?.session_id ?? null;
    if (at === undefined || rev === undefined || typeof at.data.text_rev !== "number") return null;
    if (at.data.text_rev !== rev || at.data.session === undefined || at.data.session !== session)
      return null;
    return closed;
  } catch {
    return null;
  }
}

/**
 * Opens the blocker of a card for the TL of its project. One open blocker for each card and
 * cause: a repeat returns the open row. The row names the card's stage now.
 */
export function openBlocker(
  store: Store,
  spec: BlockerSpec,
): { readonly blocker: BlockerRow; readonly fresh: boolean } {
  const closed = spec.again === true ? null : repeatOfClosed(store, spec);
  if (closed !== null) {
    store.appendEvent("blocker-suppressed", {
      blocker: closed.id,
      card: spec.card,
      cause: spec.cause,
    });
    // Nothing new is opened: the closed row is returned, so `fresh` is false.
    return { blocker: closed, fresh: false };
  }
  return store.openBlocker({
    card: spec.card,
    project: spec.project,
    cause: spec.cause,
    detail: spec.detail,
    remedy_kind: spec.remedy.kind,
    remedy: remedyText(spec.remedy),
    recheck: JSON.stringify(BlockerCheck.parse(spec.check)),
    stage: store.cardStageLabel(spec.card),
    fixture: filedByVerifier(store, spec.card),
    kind: spec.kind ?? "card",
    holder: spec.holder ?? blockerRoute({ type: "card", project: spec.project }),
  });
}

/**
 * Opens the blocker of a finding that held a message before: no remedy is known, so the TL
 * decides. A finding of a card with no known project opens nothing; false then.
 */
export function openFindingBlocker(
  store: Store,
  project: string | null | undefined,
  spec: Omit<BlockerSpec, "project" | "remedy" | "check"> & { readonly check?: BlockerCheck },
): boolean {
  if (project == null || project === "") return false;
  openBlocker(store, {
    ...spec,
    project,
    remedy: { kind: "none" },
    check: spec.check ?? { kind: "holder-answer" },
  });
  return true;
}

/**
 * Opens the blocker of a refusal about a card: its cause and remedy are the typed ones of the
 * refusal. A refusal of a card with no known project opens nothing; null then. A repeat of the
 * same cause returns the open row.
 */
export function openRefusalBlocker(
  store: Store,
  project: string | null | undefined,
  card: string,
  r: Refusal,
  check: BlockerCheck = { kind: "holder-answer" },
  again?: true,
): BlockerRow | null {
  if (project == null || project === "") return null;
  // A card outside the scope of `owns` gets no blocker row. The last read decides: the row is
  // devd's own record, and any tracker comment about it goes through the write check.
  if (!store.inScope(card)) return null;
  // A parked card is out of work: a spec review blocker would ask for an edit nobody makes.
  if (r.cause.startsWith("spec-review.") && activeParks(store).has(card)) return null;
  return openBlocker(store, {
    card,
    project,
    cause: r.cause,
    // The first line only: a later line may quote text of the card.
    detail: `${r.code}: ${r.detail.split("\n")[0] ?? r.detail}`,
    remedy: r.remedy,
    check,
    ...(again === true ? { again } : {}),
  }).blocker;
}

/** The project of a card by its newest Engineer session, or null when none is known. */
export function projectOfCardSession(store: Store, card: string): string | null {
  return store.newestEngineerSession(card)?.project ?? null;
}

/** `3 passes in a row` of one card error: counts the pass, and opens the blocker at the third. */
export function observeFailure(
  store: Store,
  project: string,
  card: string,
  stage: string,
  error: string,
  passKey: string = project,
): BlockerRow | null {
  const streak = store.noteCardFailure(passKey, card, stage, error);
  if (streak < FAILURE_PASSES) return null;
  return openBlocker(store, {
    card,
    project,
    cause: `card-error.${stage}`,
    detail: `${stage} failed for ${card} on ${streak} passes in a row: ${error}`,
    remedy: { kind: "none" },
    check: { kind: "failure", stage, threshold: FAILURE_PASSES },
  }).blocker;
}

/**
 * Opens a blocker for an open card whose `mark` has stood unchanged for `STALL_MINUTES` of store
 * clock time. `mark` is what changed last: the stage and the newest progress time of the card's
 * sessions. A changed mark starts the time again, and so does a card that a pass did not see.
 * Passes alone never open it, and a card with a blocker open gets no second one.
 */
export function observeStall(
  store: Store,
  project: string,
  card: string,
  mark: string,
  atWork = false,
): BlockerRow | null {
  const run = store.noteCardFailure(project, card, STALL_STAGE, mark);
  const now = store.now();
  let latest: EventRow | undefined;
  for (const e of store.eventsOfKind(STALL_MARK)) if (e.data.card === card) latest = e;
  let since = latest?.at ?? now;
  if (latest === undefined || latest.data.mark !== mark || run === 1) {
    store.appendEvent(STALL_MARK, { card, mark });
    since = now;
  }
  if (atWork || now - since < STALL_MS) return null;
  if (store.listBlockers().some((b) => ownRecord(b.card, b.project, card, project))) return null;
  return openBlocker(store, {
    card,
    project,
    cause: "stall",
    detail: `${card} had no stage change and no session progress for ${STALL_MINUTES} minutes`,
    remedy: { kind: "none" },
    check: { kind: "holder-answer" },
  }).blocker;
}

/** The text a TL gets for a blocker: the cause, the remedy, the deadline and the ways out. */
function tlText(b: BlockerRow, answer: string | null): string {
  const deadline = b.deadline_at === null ? "none" : new Date(b.deadline_at).toISOString();
  const remedy =
    b.remedy_kind === "self"
      ? b.remedy === ""
        ? "devd applies it itself"
        : b.remedy
      : b.remedy_kind === "none"
        ? "none known: decide, or escalate"
        : `${b.remedy_kind}: ${b.remedy}`;
  return [
    `blocker ${b.id} on ${b.card} (project ${b.project}): ${b.cause}`,
    b.detail,
    `remedy: ${remedy}`,
    ...(answer === null ? [] : [`the EM answered: ${answer}`]),
    `deadline: ${deadline} (${BLOCKER_DEADLINE_MS / 60_000} minutes)`,
    "Your ways to end your part:",
    "1. fix it; devd reads the fact itself and closes the blocker",
    `2. devd blocker escalate ${b.id} --reason <text>`,
    `3. devd blocker missing ${b.id} --capability <text>`,
  ].join("\n");
}

/**
 * Delivers the blocker to its TL once: counts the delivery and writes the one message. A fixture
 * writes its row and counts, and no wake follows (the wake rules skip it).
 */
export function deliverToTl(store: Store, id: number, answer: string | null = null): void {
  store.atomicallyNow(() => {
    const b = store.getBlocker(id);
    if (b === null) throw new Error(`no blocker ${id}`);
    store.countBlockerDelivery(id, "tl");
    store.addDevdMessage({
      kind: "blocker-tl",
      type: "message",
      from: "devd",
      to: `tl:${b.project}`,
      card_id: b.card,
      text: tlText(store.getBlocker(id) ?? b, answer),
    });
    store.appendEvent("blocker.delivered", { blocker: id, card: b.card, to: "tl" });
  });
}

/** The text an EM gets for a blocker: the cause, the lines of how it came, and the way to answer. */
function emText(b: BlockerRow, how: readonly string[]): string {
  return [
    `blocker ${b.id} on ${b.card} (project ${b.project}): ${b.cause}`,
    b.detail,
    ...how,
    `answer with: devd blocker answer ${b.id} --text <text>`,
  ].join("\n");
}

/**
 * Delivers a blocker that `em` holds from its opening to `em` once: counts the delivery and
 * writes the one message. Used where no tech lead exists to hold the blocker first.
 */
export function deliverToEm(store: Store, id: number): void {
  store.atomicallyNow(() => {
    const b = store.getBlocker(id);
    if (b === null) throw new Error(`no blocker ${id}`);
    store.countBlockerDelivery(id, "em");
    store.addDevdMessage({
      kind: "blocker-em",
      type: "message",
      from: "devd",
      to: "em",
      card_id: b.card,
      text: emText(b, ["no tech lead exists on this install: you hold it"]),
    });
    store.appendEvent("blocker.delivered", { blocker: id, card: b.card, to: "em" });
  });
}

/** The marker the comment of an escalation holds, so a second run finds it. */
export const markerOf = (id: number): string => `[devd-blocker:${id}]`;

/** Why a blocker is not escalated, or null when it may be. */
function escalationRefusal(b: BlockerRow | null): string | null {
  if (b === null) return "no such blocker";
  if (b.state === "closed") return `blocker ${b.id} is closed`;
  if (!b.owner.startsWith("tl:") || b.em_deliveries >= BLOCKER_MAX_EM)
    return `blocker ${b.id} was already escalated to the EM`;
  return null;
}

/** True when the blocker is open and a TL holds it: the only one that moves to the EM. */
function heldByTl(b: BlockerRow | null): b is BlockerRow {
  return b !== null && b.state === "open" && b.owner.startsWith("tl:");
}

/** The text of the comment that hands the blocker to the EM. */
function commentText(b: BlockerRow, reason: string): string {
  return `blocked on EM: ${reason} (${b.cause}; blocker ${b.id}) ${markerOf(b.id)}`;
}

/**
 * Ends an escalation that can never succeed: records the refusal once and moves the blocker to the
 * EM with no comment, so the missed-deadline step does not pick it again.
 */
function endRefused(
  store: Store,
  b: BlockerRow,
  id: number,
  error: string,
  cause: string,
): { readonly ok: false; readonly error: string } {
  store.atomicallyNow(() => {
    const now = store.getBlocker(id);
    if (!heldByTl(now)) return;
    store.moveBlocker(id, now.seq, "open", "em", cause);
    store.appendEvent("blocker.refused", { blocker: id, card: b.card, error });
  });
  return { ok: false, error };
}

/** The id of the comment that holds the marker of the blocker: an existing one, else a new one. */
async function commentOf(
  store: Store,
  tracker: Pick<Tracker, "card" | "comment">,
  b: BlockerRow,
  id: number,
  reason: string,
): Promise<
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string }
> {
  if (b.comment_id !== null) return { ok: true, value: b.comment_id };
  // The caller read this key as a tracker id already.
  const card = trackerId(b.card);
  const read = await tracker.card(card);
  if (!read.ok) {
    // A card the tracker does not hold can never be read: end it. Any other error may pass later.
    if (read.error.kind === "not-found")
      return endRefused(store, b, id, `${b.card} was not found: no comment can post`, "not-found");
    return { ok: false, error: `could not read the comments of ${b.card}: ${read.error.kind}` };
  }
  const at = read.value.comments.findIndex((c) => c.includes(markerOf(id)));
  const known = at >= 0 ? read.value.commentIds[at] : undefined;
  if (known !== undefined) return { ok: true, value: known };
  const posted = await tracker.comment(card, commentText(b, reason));
  if (posted.ok) return { ok: true, value: posted.value };
  // The write guard refuses a card outside `owns` every time: end it, send nothing.
  if (posted.error.kind === "out-of-scope")
    return endRefused(store, b, id, posted.error.detail, "out-of-scope");
  return { ok: false, error: `the comment did not post: ${posted.error.kind}` };
}

/**
 * Hands the blocker to the EM: one card comment that starts `blocked on EM:` (an existing one
 * with the marker is taken), then, in one store write, the comment id, the owner `em`, the
 * holder `em` (open) and the one message to the EM. A comment that fails to post stores
 * nothing. `capability` also stores the capability-gap record. The tracker stage does not move.
 */
export async function escalateBlocker(
  store: Store,
  tracker: Pick<Tracker, "card" | "comment">,
  id: number,
  reason: string,
  how: { readonly by: string; readonly capability?: string; readonly byDevd?: boolean },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const b = store.getBlocker(id);
  const refused = escalationRefusal(b);
  if (refused !== null || b === null) return { ok: false, error: refused ?? "no such blocker" };
  // The blocker holds the card's key; the tracker takes its id.
  const card = trackerIdSafe(b.card);
  if (!card.success) {
    return endRefused(store, b, id, `${b.card} is not a tracker card`, "not-a-card");
  }
  const found = await commentOf(store, tracker, b, id, reason);
  if (!found.ok) return found;
  const commentId = found.value;
  const comment = commentId;
  store.atomicallyNow(() => {
    const now = store.getBlocker(id);
    if (!heldByTl(now)) return;
    store.moveBlocker(id, now.seq, "open", "em", how.byDevd === true ? "missed" : "escalated", {
      comment_id: comment,
    });
    store.countBlockerDelivery(id, "em");
    store.addDevdMessage({
      kind: "blocker-em",
      type: "message",
      from: "devd",
      to: "em",
      card_id: b.card,
      text: emText(b, [
        `escalated by ${how.by}: ${reason}`,
        ...(how.capability === undefined ? [] : [`missing capability: ${how.capability}`]),
      ]),
    });
    if (how.capability !== undefined) recordCapabilityGap(store, b, how.capability);
    store.appendEvent("blocker.delivered", { blocker: id, card: b.card, to: "em" });
    store.appendEvent("blocker.escalated", {
      blocker: id,
      card: b.card,
      by: how.byDevd === true ? "devd" : "tl",
      reason:
        how.byDevd === true
          ? "missed-two-deadlines"
          : how.capability === undefined
            ? "tl"
            : "missing-capability",
      comment: comment,
    });
  });
  return { ok: true };
}

/** One capability-gap record with the cause `missing-capability`; the same capability adds the card. */
function recordCapabilityGap(store: Store, b: BlockerRow, capability: string): void {
  const known = store
    .listGaps()
    .find(
      (g) =>
        g.project === b.project &&
        g.cause_kind === "missing-capability" &&
        g.resource === capability,
    );
  if (known !== undefined) {
    if (!known.cards.includes(b.card)) store.saveGap({ ...known, cards: [...known.cards, b.card] });
    return;
  }
  store.saveGap({
    project: b.project,
    cause_kind: "missing-capability",
    resource: capability,
    state: "open",
    cards: [b.card],
    count_at_report: 0,
    waiting_at: null,
    landed_at: null,
  });
}

/** What the EM's answer does at the next pass, once the check has run. */
export function answerBlocker(store: Store, id: number, text: string): string | null {
  const b = store.getBlocker(id);
  if (b === null) return "no such blocker";
  if (b.state !== "open" || b.owner !== "em") return `blocker ${id} does not wait on the EM`;
  if (!store.answerBlocker(id, text)) return `blocker ${id} is answered already`;
  store.appendEvent("blocker.answered", { blocker: id, card: b.card });
  return null;
}

/**
 * True when a stored record names the card `key` of `project`: by the key, or, for a record from
 * before the keys, by its bare id with this project (or none). A record of the same number in
 * another tracker never counts.
 */
function ownRecord(
  stored: string,
  storedProject: string | null | undefined,
  key: string,
  project: string,
): boolean {
  if (stored === key) return true;
  return stored === trackerIdOf(key) && (storedProject ?? project) === project;
}

/** The cards with an unmet owner need, as stored: a key, or a bare id of this project's need. */
function ownerNeedCards(store: Store, project: string): Set<string> {
  const cards = new Set<string>();
  for (const n of unmetOwnerNeeds(store))
    if (parseCardKey(n.card) !== null || (n.project ?? project) === project) cards.add(n.card);
  return cards;
}

function holdsOwnerNeed(needCards: ReadonlySet<string>, card: string): boolean {
  if (needCards.has(card) || needCards.has(trackerIdOf(card))) return true;
  // A card with no key names no tracker: a need of any key with its number holds it.
  return parseCardKey(card) === null && [...needCards].some((n) => trackerIdOf(n) === card);
}

/** A park is stored under the key, or under the bare id for the project that `activeParks` read. */
function holdsPark(parks: ReadonlyMap<string, unknown>, card: string): boolean {
  return parks.has(card) || parks.has(trackerIdOf(card));
}

type StallCtx = { readonly store: Store; readonly config?: Config };

/** Counts one card for the stall check, unless it waits by design. */
function observeOpenCard(
  ctx: StallCtx,
  project: string,
  card: string,
  skip: {
    readonly held: ReadonlySet<string>;
    readonly parks: ReadonlyMap<string, unknown>;
    readonly needs: ReadonlySet<string>;
  },
): void {
  const stage = ctx.store.cardStageRow(card)?.stage;
  if (skip.held.has(card) || holdsPark(skip.parks, card) || holdsOwnerNeed(skip.needs, card))
    return;
  // A card that waits to start, or that devd holds as finished, is not stalled.
  if (stage === "todo" || stage === "backlog" || stage === "done" || stage === "canceled") return;
  const sessions = ctx.store
    .listSessions()
    .filter((r) => r.card_id !== null && ownRecord(r.card_id, r.project, card, project));
  const progress = sessions.map((r) => ctx.store.progressAt(r.session_id) ?? 0);
  const newest = Math.max(0, ...progress);
  // A live Engineer or verifier that progressed inside the window is at work, not stalled.
  const live = sessions
    .filter((r) => r.status !== "gone")
    .some((r) => ctx.store.now() - (ctx.store.progressAt(r.session_id) ?? 0) < STALL_MS);
  // The mark is recorded while the session is at work, so its 60 minutes start at the last progress.
  observeStall(ctx.store, project, card, `${stage ?? "?"}|${newest}`, live);
}

/**
 * The cards of the project with a running Engineer that are open, not parked, not held and not
 * waiting on an owner need: each with no stage change and no session progress for
 * `STALL_MINUTES` opens a blocker. `keyOf` gives the full key of a session's card, stored bare.
 */
export function observeStalls(
  ctx: StallCtx,
  project: string,
  held: ReadonlySet<string> = new Set(),
  keyOf: (card: string) => string = (card) => card,
): void {
  const skip = {
    held,
    parks: activeParks(ctx.store, project),
    needs: ownerNeedCards(ctx.store, project),
  };
  closeBareStalls(ctx.store, project);
  const cards = new Set<string>();
  for (const r of ctx.store.listSessions())
    if (
      r.role === "engineer" &&
      r.project === project &&
      r.card_id !== null &&
      r.status !== "gone" &&
      r.wait_reason == null
    )
      cards.add(keyOf(r.card_id));
  for (const card of cards) observeOpenCard(ctx, project, card, skip);
}

/**
 * The open cards of the project with no running Engineer that the tracker graph does not hold
 * back and that no owner need holds: a started card with no stage change and no session
 * progress for `STALL_MINUTES` opens a blocker. A Todo or Backlog card waits by design.
 */
export async function observeIdleCards(
  ctx: StallCtx,
  project: string,
  cards: readonly string[],
  held: ReadonlySet<string>,
  focus?: { readonly open: OpenConnection; readonly slotHeld: ReadonlySet<string> },
): Promise<void> {
  const skip = {
    held,
    parks: activeParks(ctx.store, project),
    needs: ownerNeedCards(ctx.store, project),
  };
  closeBareStalls(ctx.store, project);
  for (const card of cards) {
    // A card that waits for a slot or lies outside the focus list waits by design: no stall.
    const why =
      focus?.slotHeld.has(card) === true
        ? "waits for a slot"
        : focus !== undefined && (await outsideFocus(ctx, project, card, focus.open, skip))
          ? "outside the focus list"
          : null;
    if (why === null) observeOpenCard(ctx, project, card, skip);
    else closeStalls(ctx.store, card, why);
  }
  closeOldStalls(ctx, project, cards);
}

/**
 * Closes the open stall blockers of the project that the idle-card visit never reaches: a card
 * that is Done, Canceled, has no started stage or is absent from the visit list (outside the
 * focus list), and a card whose running Engineer made progress inside the window. It reads the
 * stored stage and the stored sessions only, never the tracker, so the read cap of a pass does
 * not limit it. A card in the visit list with a stalled Engineer, or none, keeps its blocker.
 */
function closeOldStalls(ctx: StallCtx, project: string, visited: readonly string[]): void {
  const seen = new Set(visited);
  const sessions = ctx.store.listSessions();
  for (const b of ctx.store.listBlockers()) {
    if (b.cause !== "stall" || b.project !== project) continue;
    const own = sessions.filter(
      (r) =>
        r.role === "engineer" &&
        r.status !== "gone" &&
        r.card_id !== null &&
        ownRecord(r.card_id, r.project, b.card, project),
    );
    const progressed = own.some(
      (r) => ctx.store.now() - (ctx.store.progressAt(r.session_id) ?? 0) < STALL_MS,
    );
    const why = oldStallReason(
      ctx.store.cardStageRow(b.card)?.stage,
      progressed,
      own.length > 0,
      seen.has(b.card),
    );
    if (why !== null) closeStalls(ctx.store, b.card, why);
  }
}

/**
 * Closes the open stall blockers of the project that name a card by its bare id: the check opens
 * them under the key now, and a bare id reads the newest stage row of any tracker.
 */
function closeBareStalls(store: Store, project: string): void {
  if (bareIdCompat()) return;
  for (const b of store.listBlockers())
    if (b.cause === "stall" && b.project === project && parseCardKey(b.card) === null)
      store.closeBlocker(b.id, "the stall check names the card by its key", "self");
}

/** Why a stall blocker no longer holds, or null when it stays open. */
function oldStallReason(
  stage: CardStage | undefined,
  progressed: boolean,
  running: boolean,
  visited: boolean,
): string | null {
  if (stage === "done") return "card is Done";
  if (stage === "canceled") return "card is Canceled";
  if (stage === "todo" || stage === "backlog") return "card has no started stage";
  if (progressed) return "running Engineer made progress";
  return running || visited ? null : "outside the focus list";
}

/** Closes the open stall blockers of the card with the fact that it waits by design. */
function closeStalls(store: Store, card: string, fact: string): void {
  for (const b of store.listBlockers({ card }))
    if (b.cause === "stall") store.closeBlocker(b.id, fact, "self");
}

/**
 * True when a started card lies outside the focus list of its connection. The tracker is read
 * only for a card that would now open or hold a stall blocker; any other card is not read.
 */
async function outsideFocus(
  ctx: StallCtx,
  project: string,
  card: string,
  open: OpenConnection,
  skip: { readonly parks: ReadonlyMap<string, unknown>; readonly needs: ReadonlySet<string> },
): Promise<boolean> {
  if (
    open.focusEpics === undefined ||
    holdsPark(skip.parks, card) ||
    holdsOwnerNeed(skip.needs, card)
  )
    return false;
  const stage = ctx.store.cardStageRow(card)?.stage;
  if (stage === "todo" || stage === "backlog") return false;
  const holds = ctx.store
    .listBlockers()
    .some((b) => b.cause === "stall" && ownRecord(b.card, b.project, card, project));
  let latest: EventRow | undefined;
  for (const e of ctx.store.eventsOfKind(STALL_MARK)) if (e.data.card === card) latest = e;
  const due = latest !== undefined && ctx.store.now() - latest.at >= STALL_MS;
  if (!holds && !due) return false;
  const read = await readCard(open, trackerIdOf(card));
  // A failed read keeps the card under the stall check.
  return read.ok && focusRefusal(open, read.value) !== null;
}

/** The ids of the cards with a blocker that has not closed: no wake names them. */
export function cardsWithBlocker(store: Store): Set<string> {
  return new Set(store.listBlockers().map((b) => b.card));
}

/** True for the message of a blocker of a fixture card: it is stored and counted, and wakes no one. */
export function isFixtureMessage(store: Store, m: { readonly text: string }): boolean {
  const id = /^blocker (\d+) on /.exec(m.text)?.[1];
  return id !== undefined && store.getBlocker(Number(id))?.fixture === 1;
}
