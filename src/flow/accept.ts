import { CardId } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { EventRow, Store } from "../core/store.ts";
import { waivedReasons } from "../pmv/pmv.ts";
import {
  type CardCache,
  type CardError,
  type CardView,
  isCanceledState,
  isClosedState,
  type OpenConnection,
  viewOfCard,
} from "../trackers/cards.ts";
import { moveStage } from "../trackers/stage.ts";
import type { TrackerState } from "../trackers/tracker.ts";
import {
  doneOverride,
  holdingRefusal,
  mergeEvidence,
  mergeOnlyHolds,
  outsideDone,
} from "./acceptance.ts";

/** What a Done move rests on, as the `card.accepted` event stores it. */
type AcceptedKind = "pass" | "waived" | "merge-only" | "already-satisfied" | "override";

/** The authority a Done move is made on. */
export type Authority = "tick" | "decision" | "satisfied" | "merged";

/** One explicit decision for the current landing, recorded by a person through a command. */
export function recordOverride(
  store: Store,
  card: string,
  connection: string,
  actor: string,
  reason: string,
  action: "done" | "spawn" | "resume" = "done",
): number {
  return store.appendEvent("card.override", {
    card,
    connection,
    landing: store.landingCommit(CardId.parse(card)),
    action,
    actor,
    reason,
  });
}

/**
 * True when the tracker state ends the card for devd: canceled, or another closed state while
 * `outsideDone` does not hold.
 */
export function closedForDevd(
  store: Store,
  open: OpenConnection,
  card: string,
  state: Pick<TrackerState, "name" | "type">,
): boolean {
  if (!isClosedState(open, state)) return false;
  return isCanceledState(open, state) || !outsideDone(store, card, open.name);
}

const NUM = String.raw`\(?\s*\d+(?:\.\d+)?\s*\)?`;
const SUBTRACT = new RegExp(String.raw`\$now\s*-\s*(${NUM}(?:\s*\*\s*${NUM})*)`, "g");

/** The query with its string literals, quoted names and comments blanked out. */
function withoutQuoted(query: string): string {
  return query.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
}

/**
 * The longest time (ms) that a symptom query subtracts from `$now`, written as a number or as a
 * product of numbers. A query that subtracts nothing has a window of 0.
 */
export function symptomWindowMs(query: string): number {
  let longest = 0;
  for (const m of withoutQuoted(query).matchAll(SUBTRACT)) {
    const product = (m[1] ?? "")
      .split("*")
      .reduce((n, f) => n * Number(f.replace(/[()\s]/g, "")), 1);
    if (Number.isFinite(product) && product > longest) longest = product;
  }
  return longest;
}

/**
 * True when a stored not-fell check ran before the window of its query had passed: it neither
 * settles its landing nor holds the card out of Done. The window counts from the landing, or from
 * the baseline that a replace wrote.
 */
export function earlyCheck(store: Store, check: EventRow): boolean {
  if (check.data.result !== "not-fell") return false;
  const card = String(check.data.card);
  const landingId = check.data.landing;
  if (typeof landingId !== "number") return false;
  let landingAt: number | null = null;
  store.eachEventNewestFirst("card.landed", { card }, (e) => {
    if (e.id !== landingId) return true;
    landingAt = e.at;
    return false;
  });
  // The baseline and the query as they were when the check ran.
  const found: { read: EventRow | null } = { read: null };
  store.eachEventNewestFirst("card.symptom-read", { card, landing: landingId }, (e) => {
    if (e.id > check.id) return true;
    found.read = e;
    return false;
  });
  const read = found.read;
  if (landingAt === null || read === null) return false;
  let replaced: string | null = null;
  store.eachEventNewestFirst("card.symptom-replaced", { card }, (e) => {
    if (e.id > check.id) return true;
    if (typeof e.data.query === "string") replaced = e.data.query;
    return false;
  });
  const query = replaced ?? String(read.data.query);
  const since = read.data.replaces === undefined ? landingAt : Math.max(landingAt, read.at);
  return check.at - since < symptomWindowMs(query);
}

/**
 * True when the card's newest symptom check found the number not fallen and no landing has come
 * since: the card was reopened and stays out of Done until it lands again.
 */
export function symptomHeld(store: Store, card: string): boolean {
  const last = store.eventWhere("card.symptom-checked", { card }, "newest");
  if (last === null || last.data.result !== "not-fell" || earlyCheck(store, last)) return false;
  return (store.newestLandingLenient(card)?.id ?? 0) < last.id;
}

/**
 * True when the card is held by the symptom check and its newest symptom-unfallen move to todo
 * has no landing after it, whatever moves came later. Only such a hold may be closed by a
 * recorded override; any other hold stays.
 */
function symptomReopened(store: Store, card: string): boolean {
  if (!symptomHeld(store, card)) return false;
  const reopen = store
    .cardEventsOfKind(card, "card.moved")
    .filter((e) => e.data.state === "todo" && e.data.cause === "symptom-unfallen")
    .at(-1);
  return reopen !== undefined && (store.newestLandingLenient(card)?.id ?? 0) < reopen.id;
}

/** True when the symptom hold stops `authority`: only a decision may close the symptom's own reopen. */
function heldAgainst(store: Store, card: string, authority: string): boolean {
  return symptomHeld(store, card) && !(authority === "decision" && symptomReopened(store, card));
}

/** Why the stored record does not hold for `merged` or `tick`, or null. */
function recordRefusal(
  store: Store,
  card: string,
  authority: "tick" | "merged",
  commit: string | null,
  noEnvironmentNow: boolean,
): string | null {
  if (authority === "merged")
    return mergeOnlyHolds(store, card, { noEnvironmentNow })
      ? null
      : `card ${card} has no merge and green checks to rest on, or its repo has an environment to deploy to`;
  return commit === null
    ? `card ${card} has no landing`
    : holdingRefusal(
        waivedReasons(store, card, commit),
        card,
        commit,
        store.getPmvVerdict(card, commit),
      );
}

/** Why `authority` may not move the card to Done now, or null. */
function acceptRefusal(
  cache: CardCache,
  open: OpenConnection,
  card: string,
  authority: Authority,
  commit: string | null,
  noEnvironmentNow: boolean,
): string | null {
  if (heldAgainst(cache.store, card, authority))
    return `card ${card} was reopened because its symptom number did not fall; it needs a new landing`;
  if (authority === "satisfied")
    return commit === null && cache.store.hasCardSatisfied(card)
      ? null
      : `card ${card} has no verified already-satisfied finish`;
  if (authority === "decision") {
    const override =
      commit === null
        ? cache.store
            .cardEventsOfKind(card, "card.override")
            .some(
              (e) =>
                e.data.connection === open.name &&
                e.data.landing === null &&
                e.data.action === "done",
            )
        : doneOverride(cache.store, card, commit, open.name);
    return override ? null : `card ${card} has no override for its current landing`;
  }
  return recordRefusal(cache.store, card, authority, commit, noEnvironmentNow);
}

/** The kind of acceptance an authority gives; a verdict that fails only waived criteria is `waived`. */
function kindOf(store: Store, card: string, authority: Authority, commit: string | null) {
  if (authority === "merged") return "merge-only";
  if (authority === "satisfied") return "already-satisfied";
  if (authority === "decision") return "override";
  const verdict = commit === null ? null : store.getPmvVerdict(card, commit);
  return verdict?.verdict === "PASS" ? "pass" : "waived";
}

/**
 * Appends the one `card.accepted` event of this landing, inside the stage move's transaction. A
 * landing that has it already (a retry after a failed tracker write) gets no second one. A
 * merge-only acceptance also finishes the card's landing task, which no verdict closes.
 */
function recordAccepted(
  store: Store,
  connection: string,
  card: string,
  authority: Authority,
  commit: string | null,
): void {
  const landing = store.eventWhere("card.landed", { card }, "newest")?.id ?? 0;
  if (store.eventExists("card.accepted", { card, connection, landing })) return;
  const kind: AcceptedKind = kindOf(store, card, authority, commit);
  const evidence = kind === "merge-only" ? mergeEvidence(store, card) : null;
  store.appendEvent("card.accepted", {
    card,
    connection,
    commit,
    landing,
    kind,
    ...(evidence === null
      ? {}
      : { rule: evidence.rule, head: evidence.head, checks_event: evidence.checksEvent }),
  });
  if (kind === "merge-only" && commit !== null) store.closeLandedCard(card, commit, "PASS");
}

/** The sole automatic/command Done writer. An explicit decision never masquerades as a PASS. */
export async function accept(
  cache: CardCache,
  open: OpenConnection,
  card: string,
  authority: Authority,
  context: {
    actor: string;
    cause: string;
    /** The card's current identifier, when the caller read the card in this pass. */
    currentId?: string;
    commit?: string;
    through?: number;
    /** For the authority `merged`: the repo config read now still has no `pmv_environment`. */
    noEnvironmentNow?: boolean;
  },
): Promise<Result<CardView, CardError>> {
  const commit = cache.store.landingCommit(CardId.parse(card));
  const noEnvironmentNow = context.noEnvironmentNow === true;
  const refusal = acceptRefusal(cache, open, card, authority, commit, noEnvironmentNow);
  if (refusal !== null)
    return err({
      kind: "refused",
      detail: `${refusal}; an explicit decision needs --override --reason "<text>"`,
    });
  // The card's own stage is the truth: a person's move in the tracker never decides it.
  const moved = await moveStage(cache, open, card, "done", context.cause, {
    ...(context.currentId === undefined ? {} : { currentId: context.currentId }),
    extra: {
      actor: context.actor,
      ...(context.commit === undefined ? {} : { commit: context.commit }),
      ...(context.through === undefined ? {} : { through: context.through }),
    },
    guard: () => {
      if (cache.store.landingCommit(CardId.parse(card)) !== commit)
        return `card ${card} landing changed during acceptance; retry for the current landing`;
      if (heldAgainst(cache.store, card, authority))
        return `card ${card} was reopened because its symptom number did not fall`;
      return authority === "tick" || authority === "merged"
        ? recordRefusal(cache.store, card, authority, commit, noEnvironmentNow)
        : null;
    },
    record: () =>
      recordAccepted(
        cache.store,
        open.name,
        card,
        authority,
        authority === "satisfied" ? (context.commit ?? commit) : commit,
      ),
  });
  if (moved.failure !== null && typeof moved.failure === "object") return err(moved.failure);
  return moved.view === null ? viewOfCard(cache, open, card) : ok(moved.view);
}

/**
 * `accept` on the record a tick or a person's move rests on: the merge and its checks when
 * `merged` (see `mergeOnlyHolds`), else the verdict. `merged` is true only after the caller read
 * that the repo config has no `pmv_environment` now.
 */
export function acceptLanding(
  cache: CardCache,
  open: OpenConnection,
  card: string,
  merged: boolean,
  context: Omit<Parameters<typeof accept>[4], "noEnvironmentNow">,
): Promise<Result<CardView, CardError>> {
  return accept(cache, open, card, merged ? "merged" : "tick", {
    ...context,
    noEnvironmentNow: merged,
  });
}
