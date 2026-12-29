import { storedCardGaps } from "../core/card-gaps.ts";
import { STAGE_LABEL } from "../core/card-stage.ts";
import type { Config } from "../core/config.ts";
import { CardId, trackerIdOf } from "../core/ids.ts";
import { issueAllowlistRefusal } from "../core/issue-allowlist.ts";
import { cardEdit, configCommand, NONE, type Refusal, typedRefusal } from "../core/refusal.ts";
import { evidenceApproval } from "../core/spec-evidence.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { landingState } from "../flow/acceptance.ts";
import { handedToTl } from "../flow/rounds.ts";
import { openFailure } from "./done-readiness.ts";

export type AdmissionDeps = {
  readonly store: Store;
  readonly config?: Pick<Config, "projects" | "hq">;
};
export type Override = { readonly actor: string; readonly reason: string };

/**
 * Both persisted landing forms predate admission; keep the legacy offline guard. A landing
 * whose check has an open failure counts as no landing: the card is still open.
 */
export function hasLanding(store: Store, card: string): boolean {
  const id = CardId.parse(card);
  // After the last verifier round the card waits for the TL: the Engineer is not resumed.
  if (handedToTl(store, card)) return true;
  if (store.landingCommit(id) === null && store.getCard(id)?.merge_time == null) return false;
  const state = landingState(store, card);
  // A report the verifier could not judge is no failure: the card stays landed, and the Engineer
  // is not resumed for it.
  if (state.verdict?.verdict === "CANNOT_JUDGE") return true;
  return !openFailure(state);
}

/**
 * True when the card's own stage shows it open again after a landing: `backlog`, `todo`, or
 * `in_progress` that something other than the start of a verifier set. A card with no stage row
 * is at `todo`, as D1 reads it.
 */
export function reopenedStage(store: Store, card: string): boolean {
  const stage = store.cardStage(card);
  if (stage === "backlog" || stage === "todo") return true;
  return stage === "in_progress" && !verifierSetInProgress(store, card);
}

/**
 * True when the card's newest move, to `in_progress`, is the one that the start of a verifier made,
 * and no FAIL verdict of the live check or move to `todo` or `backlog` came after the newest landing. A reopened verification
 * only orders a new verifier, so it does not open the card. A spawn writes its session first and then the move,
 * so the newest session that started by then is the one that moved the card.
 */
function verifierSetInProgress(store: Store, card: string): boolean {
  const key = store.cardStageRow(card)?.card ?? card;
  const moved = store.eventWhere("card.moved", { card: key }, "newest");
  if (moved === null || moved.data.state !== "in_progress" || moved.data.cause !== "spawn")
    return false;
  const sessions = store.listSessions().filter((s) => s.role === "engineer" && s.card_id === card);
  const starter = sessions
    .filter((s) => s.started_at <= moved.at)
    .sort((a, b) => b.started_at - a.started_at)[0];
  if (starter?.verifier !== true) return false;
  // After the newest landing, a FAIL verdict of the live check or a move to `todo` or `backlog`
  // opened the card again. A new landing ends that reopen.
  const landed = store.eventWhere("card.landed", { card }, "newest")?.id ?? 0;
  const failed = store
    .cardEventsOfKind(card, "pmv.verdict")
    .some((e) => e.id > landed && e.data.verdict === "FAIL");
  const parked = store
    .cardEventsOfKind(key, "card.moved")
    .some((e) => e.id > landed && (e.data.state === "todo" || e.data.state === "backlog"));
  return !failed && !parked;
}

/** A request-scoped guard; a decision from an earlier request is never admission authority. */
export function admit(
  action: "spawn" | "resume",
  row: Parameters<typeof admitRefusal>[1],
  deps: AdmissionDeps,
  decision?: Override,
): string | null {
  return admitRefusal(action, row, deps, decision)?.detail ?? null;
}

/** The causes of an admission refusal that is no blocker: the card is closed or parked on purpose. */
/** The refusal of a start or resume for a card of a project whose TL was stopped on purpose. */
export function projectStopRefusal(project: string | null): Refusal {
  const resume = `devd resume tl:${project}`;
  return typedRefusal(
    "project-stopped",
    "admit.project-stopped",
    configCommand(resume),
    `project ${project} is stopped; resume its TL first`,
    "a project whose TL runs",
    resume,
  );
}

export const ADMISSION_NO_BLOCKER: readonly string[] = ["admit.landed", "admit.parked"];

/** `admit`, with the typed refusal: its cause, remedy and the text a caller shows. */
export function admitRefusal(
  action: "spawn" | "resume",
  row: Pick<SessionRow, "role" | "card_id"> & {
    readonly project?: string | null;
    readonly verifier?: true | undefined;
  },
  deps: AdmissionDeps,
  decision?: Override,
): Refusal | null {
  if (row.role !== "engineer" || row.card_id === null) return null;
  const card = row.card_id;
  // An owner override never widens the allowlist.
  const unlisted = issueAllowlistRefusal(deps.config, row.project, card);
  if (unlisted !== null)
    return typedRefusal(
      "issue-not-listed",
      "admit.issue-not-listed",
      configCommand(
        `devd config set projects.${row.project}.issue_allowlist '<the list with ${card} added>'`,
      ),
      unlisted,
      "a card that the project's issue allowlist names",
      `add ${card} to the allowlist of project ${row.project}, then start the session again`,
    );
  if (decision !== undefined) return null;
  return (
    // A verifier runs on a landed card by design: its resume is refused only for a closed card.
    stateRefusal(card, deps, action === "resume" && row.verifier === true) ??
    parkRefusal(action, card, row.project, deps.store) ??
    specRefusal(action, card, row.project ?? null, deps)
  );
}

/** The causes of a refusal that no card edit clears: the tick leaves such a card where it is. */
const NOT_A_CARD_REFUSAL: readonly string[] = [
  "admit.parked",
  "admit.issue-not-listed",
  "admit.project-stopped",
];

/** The cause of a refusal that the saved text of the card holds: repo, criteria or Decided section. */
export const CARD_GAP_CAUSE = "admit.card-gap";

/**
 * The refusal of a spawn that a card edit clears, read from the store alone, or null. The content
 * checks run on the saved card text (none: no content refusal); the store checks are
 * `admitRefusal`'s. A park, an allowlist and a stopped project are no card refusal.
 */
export function admissionRefusalOf(
  store: Store,
  config: Config,
  project: string,
  card: string,
): Refusal | null {
  const admit = admitRefusal(
    "spawn",
    { role: "engineer", card_id: card, project },
    { store, config },
  );
  if (admit !== null && NOT_A_CARD_REFUSAL.includes(admit.cause)) return null;
  const text = store.latestCardText(card)?.description;
  const gaps = text === undefined ? [] : storedCardGaps(config, store, project, card, text);
  if (gaps.length > 0)
    return typedRefusal(
      "card-gap",
      CARD_GAP_CAUSE,
      cardEdit(`edit the card text: ${gaps.join("; ")}`),
      `card ${trackerIdOf(card)} cannot be started: ${gaps.join("; ")}`,
      "a card with a repo, numbered acceptance criteria and a valid Decided section",
      `edit the card text, then move the card to Todo again`,
    );
  // The remedy of a card the tick returns is the card's own edit: its next command.
  return admit === null ? null : { ...admit, remedy: cardEdit(admit.next) };
}

/** A park holds every start of its card, a manual one too: the tick is not the only reader. */
function parkRefusal(
  action: "spawn" | "resume",
  card: string,
  project: string | null | undefined,
  store: Store,
): Refusal | null {
  if (project === null || project === undefined) return null;
  const park = store.latestParkEvent(card, project);
  if (park?.kind !== "card.parked") return null;
  // The tick's own no-progress park yields to a resume, not to a new spawn: the resume lifts it.
  if (action === "resume" && park.data.cause === "no-progress") return null;
  const by = typeof park.data.by === "string" ? park.data.by : "unknown";
  const lift = `devd card unpark ${card} --project ${project}`;
  return refusal(
    card,
    `is parked in project ${project} by ${by}; lift the park with ${lift}`,
    "parked",
    "admit.parked",
    configCommand(lift),
    "a card that no park holds",
    lift,
  );
}

/** A resume lifts the park the tick set for no progress; a park an operator set stays. */
export function liftNoProgressPark(row: SessionRow, store: Store): void {
  if (row.card_id === null || row.project === null || row.project === undefined) return;
  const park = store.latestParkEvent(row.card_id, row.project);
  if (park?.kind === "card.parked" && park.data.cause === "no-progress")
    store.appendEvent("card.unparked", { card: row.card_id, project: row.project, by: "resume" });
}

function stateRefusal(card: string, deps: AdmissionDeps, landedOk: boolean): Refusal | null {
  const stage = deps.store.cardStage(card);
  const landed = hasLanding(deps.store, card);
  const closed = stage === "done" || stage === "canceled";
  if (closed || (landed && !landedOk && !reopenedStage(deps.store, card)))
    return refusal(
      card,
      `is ${STAGE_LABEL[stage]}${landed ? " after landing" : ""}`,
      "landed",
      "admit.landed",
      NONE,
      "a card that is open and has not landed",
      "none: the card is finished",
    );
  return null;
}

function specRefusal(
  action: "spawn" | "resume",
  card: string,
  project: string | null,
  { store, config }: AdmissionDeps,
): Refusal | null {
  // A resume starts no work: the Engineer already holds the card. The scope check reads the last passed text.
  if (action === "resume") return null;
  const evidence = evidenceApproval(store, config ?? {}, card, project);
  if (evidence !== undefined) return evidence ? null : specReviewRefusal(card);
  const state = store.cardState(card);
  if (state === null) return specReviewRefusal(card, "has no passed spec review");
  return store.specPassed(card) ? null : specReviewRefusal(card);
}

function specReviewRefusal(
  card: string,
  why = `current text has no passed spec review; run devd review spec --card ${card} (add --project <name> when needed) to review the stored description before continuing`,
): Refusal {
  const run = `devd review spec --card ${card}`;
  return refusal(
    card,
    why,
    "no-spec-pass",
    "admit.no-spec-pass",
    configCommand(run),
    "a card whose current text has a passed spec review",
    run,
  );
}

function refusal(
  card: string,
  why: string,
  code: string,
  cause: string,
  remedy: Refusal["remedy"],
  valid: string,
  next: string,
): Refusal {
  return typedRefusal(
    code,
    cause,
    remedy,
    `card ${trackerIdOf(card)} ${why}; an explicit decision needs --override --reason "<text>"`,
    valid,
    next,
  );
}

/** Recovery leaves messages pending and records an unchanged refusal only once. */
export function noteAdmissionRefusal(store: Store, row: SessionRow, reason: string): void {
  if (row.card_id === null) return;
  const data = { session: row.session_id, card: row.card_id, reason };
  if (!store.eventExists("session.resume-refused", data))
    store.appendEvent("session.resume-refused", data);
}

/** A card's state: over (Done, Canceled, or done or pmv-held with no cached row), open, landed or unknown. */
export type CardState = "over" | "open" | "landed";

/**
 * The one reader of whether a card is closed. Tick resumes, admission, undelivered messages and
 * the landed-worktree sweep use it. No network call: it reads the stored stage.
 */
export function readCardState(card: string, deps: AdmissionDeps, _warnings: string[]): CardState {
  const { store } = deps;
  // The card's own stage decides; a card with no row is at `todo`.
  const stage = store.cardStage(card);
  if (stage === "done" || stage === "canceled") return "over";
  return hasLanding(store, card) && !reopenedStage(store, card) ? "landed" : "open";
}

/**
 * Whether an over card is Done, as against Canceled. No network call: it reads the stored stage.
 */
export function isDoneCard(card: string, store: Store): boolean {
  return store.cardStage(card) !== "canceled";
}
