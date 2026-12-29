import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { readCriteria } from "../core/card-criteria.ts";
import { storedCardGaps } from "../core/card-gaps.ts";
import { isCardRef } from "../core/card-ref.ts";
import { closeOpenDecision, symptomOf } from "../core/card-sections.ts";
import { DEFAULT_STAGE_NAMES, STAGE_LABEL, stageOfName } from "../core/card-stage.ts";
import {
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  namespaceOf,
  projectNamespace,
  trackerProjectSet,
} from "../core/config.ts";
import { voidEditBacklog } from "../core/edit-restore.ts";
import { CardRef, cardKey, LinearId, parseCardKey, trackerId, trackerIdOf } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import { isEmRole, mayActAs } from "../core/role-rank.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { accept, recordOverride } from "../flow/accept.ts";
import { mergeOnlyHolds } from "../flow/acceptance.ts";
import { callerOf } from "../messages/address.ts";
import { noEnvironmentNow } from "../pmv/landed-env.ts";
import { correctedChecks, correctionRefusal } from "../pmv/rehearsal.ts";
import { holdText, incidentId, MAIN_RED_HOLD } from "../tick/base-red.ts";
import { actorOf, recordCardEdit, recordEngineerRead } from "../tick/card-rev.ts";
import {
  activeParks,
  DEFAULT_PARK_MS,
  isParkCheck,
  MAX_PARK_MS,
  PARK_CHECKS,
  PARK_ROLES,
  recordPark,
  recordUnpark,
  unparkRefusal,
} from "../tick/park.ts";
import {
  type CardCache,
  type CardError,
  type CardView,
  cardBodyText,
  cardProject,
  cardShowLine,
  checkMilestoneExists,
  commentCard,
  createCard,
  describeCardError,
  editCard,
  isSetupError,
  keyIn,
  listBacklog,
  listCards,
  listProjectCards,
  liveEngineerRefusal,
  MoveState,
  milestoneMatches,
  newCardTarget,
  type OpenConnection,
  openKeyFileConnection,
  openTlConnection,
  readCard,
  resolveCurrentMilestone,
  selectProject,
  setCardMilestone,
  showCard,
  showCardBody,
  teamAndParent,
  trackerError,
  viewOfCard,
  writeRefusal,
} from "../trackers/cards.ts";
import { moveStage, moveToBacklog } from "../trackers/stage.ts";
import {
  type CardProject,
  PRIORITY_LEVELS,
  type TrackerCard,
  type TrackerError,
} from "../trackers/tracker.ts";
import { parseCommand } from "./args.ts";
import { resolveCardArg } from "./card-arg.ts";
import { acceptAction, proposeAction, rejectAction, type SpecReview } from "./card-proposal.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { describeHqError, type HqCall, hqCallOf } from "./hq-call.ts";
import {
  callerEnv,
  handoffRefusal,
  isVerifierCaller,
  projectCallerId,
  withSessionProject,
} from "./session-project.ts";
import { resolveTrackerProject } from "./tracker.ts";

const USAGE = `usage: devd card <subcommand> [--project <name>] [--json]

subcommands:
  reproduce --card <id> runs the card's \`Failing command:\` on the base and stores each run (see devd card reproduce --help)
  park <id> --reason <text> [--until <time>] [--after <card>] [--check <name>]
                        a TL or EM parks a card: the tick starts nothing on it; unpark lifts it
  unpark <id>           lifts a park
  list [--ready|--backlog|--tracker-project <name|id>] [--milestone <text>]
                        the team's cards in a devd state; --ready: the unblocked ready cards
                        in card order (urgent, milestone, kind, priority);
                        --backlog: the backlog cards in card order, each line ending in the card age (3d, or unknown);
                        --milestone: only cards whose milestone is <text> or starts with
                        <text> and a space, or <text>, a dot and a space; --tracker-project: every card of that tracker
                        project, in any state and team, with its milestone
  show <id> [--body]    one card, read from the tracker; --body also prints its
                        description after one blank line
  move <id> <state> [--override --reason <text>]
                        move a card; state is one of ${MoveState.options.join(", ")};
                        done needs a holding post-merge verdict, or --override with a
                        reason from a TL, an EM or a call outside a session
  comment <id> <text> [--closeout]
                        add a comment to a card; --closeout posts it once, and only
                        when the card has landed
  set-milestone <id> <name>|--clear
                        set the card's project milestone by exact name, or clear it;
                        not for an engineer session
  priority <id> <none|urgent|high|medium|low> --project <p>
                        set the priority of a card in the project's own tracker project;
                        not for an engineer session
  block <id> --blocks <other> --project <p>
  unblock <id> --blocks <other> --project <p>
                        add or remove the link "<id> blocks <other>"; both cards must be in
                        the project's own tracker project; not for an engineer session
  set-spec-rounds <id> <n>
                        set the spec-round cap of one card; owner only (a call outside
                        a session), a session is refused with exit 1
  next <id> [<id>...] | --clear [--project <p>]
                        replace the project's pin list: the ready cards the Engineers pick
                        first, in this order; --clear empties it; only an EM or TL session
  create <title> --body-file <path> --type <bug|feature> --priority <urgent|high|medium|low> [--milestone <name>] [--parent <id>] [--blocked-by <id>]...
                        file a new card in the backlog; the body is read from the file;
                        the project's card_team, card_project and card_parent_default say
                        where; --parent <id> names the parent, a card of the plan team;
                        --blocked-by <id> may be given more than once: each id must be in the
                        project's tracker project, and the new card gets "<id> blocks <card>"
  edit <id> --body-file <path> [--title <text>] [--decide O<n> --answer <text>]
                        replace the card's text (and title); a ready card goes back to the
                        backlog until a spec review passes; --decide moves open decision
                        O<n> of the text into Decided, with the answer as its reason;
                        not for an engineer session
  propose <id> --body-file <path> --reason <text>
                        the card's Engineer proposes new card text; the TL gets one ask and
                        the card does not change
  accept <proposal> [--evidence-env <name>]   apply a proposal after a passing spec review
  reject <proposal> --reason <text>
                        a TL, EM or the owner refuses a proposal; the reason goes to the Engineer
`;

const OPTIONS: ParseArgsOptionsConfig = {
  project: { type: "string" },
  json: { type: "boolean" },
};
const Flags = z.strictObject({
  project: z.string().min(1).optional(),
  json: z.boolean().optional(),
});
type Flags = z.infer<typeof Flags>;

const NewTitle = z
  .string()
  .min(1)
  .max(200)
  .refine((t) => !/[\r\n]/.test(t), "the title must be one line");

/** The body of a new card: the whole file, unchanged. Usage errors name the path. */
function readBodyFile(path: string): string | { readonly error: string } {
  let text: string;
  try {
    if (!statSync(path).isFile()) return { error: `--body-file ${path}: not a file` };
    text = readFileSync(path, "utf8");
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { error: `--body-file ${path}: cannot read it (${why})` };
  }
  return text.trim() === "" ? { error: `--body-file ${path}: the file is empty` } : text;
}

/** `verbatim`: print `text` as it is, with no newline added after it. */
type Output = { readonly json: unknown; readonly text: string; readonly verbatim?: true };

const cardLine = (c: CardView) => `${c.id}  ${c.state}  ${c.title}`;

const DAY_MS = 86_400_000;

/** A card's age in whole days, as `3d`; `unknown` when its creation time is missing or 0. */
function ageText(createdAt: number, now: number): string {
  if (!(createdAt > 0)) return "unknown";
  return `${Math.max(0, Math.floor((now - createdAt) / DAY_MS))}d`;
}

/** A milestone name is kept by `--milestone <text>` when it is `text` or starts with `text` and a space, or `text`, a dot and a space. */
const inMilestone = (c: Pick<CardView, "milestone">, text: string) =>
  milestoneMatches(c.milestone, text);

/** The ids of the dropped cards that also pass an explicit `--milestone`, in list order. */
const outsideIds = (dropped: readonly TrackerCard[], milestone: string | undefined): string[] =>
  (milestone === undefined ? dropped : dropped.filter((c) => inMilestone(c, milestone))).map(
    (c) => c.id,
  );

type Action = (
  cache: CardCache,
  open: OpenConnection,
  config: Config,
) => Promise<Result<Output, CardError>>;

/** A parsed subcommand: its flags and what it does once the connection is open. */
type Parsed = {
  readonly flags: Flags;
  readonly action: Action;
  /** Set for `comment --closeout`: the args HQ runs for a worker, and a key from the key file. */
  readonly closeout?: readonly string[];
  /** Set for `card next`: the ids to pin, none for `--clear`. It runs without a connection. */
  readonly pin?: readonly string[];
  /** Set for `card set-spec-rounds`: the card and its cap. It runs without a connection. */
  readonly specRounds?: { readonly card: string; readonly rounds: number };
  /** Set for a plain `comment` or `show` from an Engineer session: the args HQ runs, as a forwarded request. */
  readonly engineerForward?: readonly string[];
  /** Set for `show --body` from an Engineer session: HQ's reply is saved here before it is printed. */
  readonly bodyForward?: { readonly id: string; readonly argv: readonly string[] };
  /**
   * Set when HQ serves the call for an Engineer session: the card that session must hold. It is
   * checked before the key file is read.
   */
  readonly sender?: string;
  /** Set when the call reads the key from the key file: a closeout, or an Engineer comment on HQ. */
  readonly keyFile?: true;
  /** A usage error found once the config is loaded, before any connection opens. */
  readonly setup?: (config: Config) => string | null;
};

/**
 * A refusal when `value` names a tracker project outside the devd project's set; null when the
 * project has no set or `value` is a member, by the text of the config or by its id.
 */
async function trackerProjectRefusal(
  open: OpenConnection,
  value: string,
): Promise<CardError | null> {
  const set = open.projectSet;
  if (set === undefined || set.includes(value)) return null;
  const id = await resolveTrackerProject(open.tracker, value);
  if (id.ok) {
    for (const member of set) {
      const found = await resolveTrackerProject(open.tracker, member);
      if (found.ok && found.value === id.value) return null;
    }
  }
  const own = open.devdProject === undefined ? "" : ` of project ${open.devdProject}`;
  return {
    kind: "refused",
    detail: `tracker project "${value}" is outside the tracker projects${own}: ${set.map((m) => `"${m}"`).join(", ")}`,
  };
}

/** `devd card list --tracker-project`: every card of one tracker project, with its milestone. */
async function projectCards(
  cache: CardCache,
  open: OpenConnection,
  value: string,
  milestone: string | undefined,
): Promise<Result<Output, CardError>> {
  const outside = await trackerProjectRefusal(open, value);
  if (outside !== null) return err(outside);
  const id = await resolveTrackerProject(open.tracker, value);
  if (!id.ok) {
    const detail = open.redact(id.error.kind === "not-found" ? "not found" : id.error.detail);
    return err({
      kind: "tracker",
      connection: open.name,
      error: { kind: "bad-response", detail },
    });
  }
  const all = await listProjectCards(cache, open, id.value);
  if (!all.ok) return all;
  const cards =
    milestone === undefined ? all.value : all.value.filter((c) => inMilestone(c, milestone));
  const text =
    cards.length === 0
      ? "no cards"
      : cards.map((c) => `${cardLine(c)}  milestone: ${c.milestone ?? "none"}`).join("\n");
  return ok({ json: cards, text });
}

/** A plain list leaves the Backlog out, so its text ends in how many cards wait there. */
async function withBacklogLine(
  cache: CardCache,
  open: OpenConnection,
  text: string,
  empty: boolean,
  plain: boolean,
  named: boolean,
  milestone: string | undefined,
): Promise<string> {
  if (!plain) return text;
  const waiting = await listBacklog(cache, open, undefined, named);
  if (!waiting.ok) return text;
  const n = waiting.value.filter(
    (c) => milestone === undefined || inMilestone(c, milestone),
  ).length;
  if (n === 0) return text;
  const note = `${n} ${n === 1 ? "card waits" : "cards wait"} in the Backlog: devd card list --backlog`;
  return empty ? note : `${text}\n${note}`;
}

/** `devd card list`: the four devd states, `--ready` or `--backlog`. */
function parseList(args: readonly string[]): Parsed | string {
  const res = parseCommand(
    args,
    {
      ...OPTIONS,
      ready: { type: "boolean" },
      backlog: { type: "boolean" },
      milestone: { type: "string" },
      "tracker-project": { type: "string" },
    },
    Flags.extend({
      ready: z.boolean().optional(),
      backlog: z.boolean().optional(),
      "tracker-project": z.string().min(1).optional(),
      milestone: z.string().min(1).optional(),
    }),
    z.tuple([]),
  );
  if (!res.ok) return res.error;
  const ready = res.value.flags.ready === true;
  const backlog = res.value.flags.backlog === true;
  if (ready && backlog) return "--backlog and --ready cannot be used together";
  const { milestone, "tracker-project": trackerProject, ...flags } = res.value.flags;
  if (trackerProject !== undefined && (ready || backlog)) {
    return "--tracker-project cannot be used with --ready or --backlog";
  }
  return {
    flags,
    action: async (cache, open) => {
      if (trackerProject !== undefined) {
        return projectCards(cache, open, trackerProject, milestone);
      }
      // `--milestone` names the milestone to read, so the working set does not narrow it.
      const named = milestone !== undefined;
      const dropped: { cards: TrackerCard[] } = { cards: [] };
      const all = backlog
        ? await listBacklog(cache, open, undefined, named, dropped)
        : await listCards({ ...cache, display: true }, open, ready, named, dropped);
      if (!all.ok) return all;
      const cards =
        milestone === undefined ? all.value : all.value.filter((c) => inMilestone(c, milestone));
      // A backlog line ends in the card's age, so a reader sees how long it has waited.
      const line = backlog
        ? (c: CardView) => `${cardLine(c)}  ${ageText(c.created_at, cache.clock.now())}`
        : cardLine;
      const text = await withBacklogLine(
        cache,
        open,
        cards.length === 0 ? "no cards" : cards.map(line).join("\n"),
        cards.length === 0,
        !backlog && !ready,
        named,
        milestone,
      );
      // A project with a set also lists the ids that only the set kept out.
      return ok({
        json:
          open.projectSet === undefined
            ? cards
            : { cards, outside_dropped: outsideIds(dropped.cards, milestone) },
        text,
      });
    },
  };
}

/** True when the store holds a claimed closeout text that the tracker does not show. */
async function closeoutMissing(
  cache: CardCache,
  open: OpenConnection,
  id: string,
): Promise<boolean> {
  const text = cache.store
    .cardEvents(keyIn(open, id))
    .findLast((e) => e.kind === "card.closeout" && typeof e.data.text === "string")?.data.text;
  if (typeof text !== "string") return false;
  const shown = await showCardBody(cache, open, id);
  return shown.ok && !shown.value.comments.some((c) => c === text);
}

/**
 * `comment --closeout`: claims the closeout in the store before the tracker call, so a
 * second caller sees the claim and posts nothing. A failed post releases the claim.
 * A caller that dies between the claim and the post leaves the claim; nothing retries it.
 */
async function closeoutComment(
  cache: CardCache,
  open: OpenConnection,
  id: string,
  body: string,
): Promise<Result<Output, CardError>> {
  const claim = cache.store.claimCloseout(keyIn(open, id), open.name, body);
  if (claim === "not-landed") return err({ kind: "not-landed", id });
  if (claim === "already") {
    const missing = await closeoutMissing(cache, open, id);
    if (missing) {
      return ok({
        json: { connection: open.name, id, commented: false, closeout: "missing" },
        text: `${id} already has a closeout; nothing posted. The tracker does not show its text; the next tick posts a never-posted claim once and checks it`,
      });
    }
    return ok({
      json: { connection: open.name, id, commented: false, closeout: "exists" },
      text: `${id} already has a closeout; nothing posted`,
    });
  }
  const done = await commentCard(open, id, body);
  if (!done.ok) {
    cache.store.releaseCloseout(keyIn(open, id), open.name);
    return done;
  }
  cache.store.markCloseoutPosted(keyIn(open, id), open.name);
  return ok({
    json: { connection: open.name, id, commented: true },
    text: `commented on ${id}`,
  });
}

/**
 * Why this caller may not change a card, or null. A session may when its stored role may
 * act as a TL, or is a Planner. A call outside a session is the owner. `DEVD_ROLE` is not read.
 */
function engineerRefusal(
  store: Store,
  env: CliDeps["env"],
  what: string,
  card?: string,
): string | null {
  const refused = handoffRefusal(store, env);
  if (refused !== null) return refused;
  const id = projectCallerId(env);
  if (id === undefined || id === "") return null;
  const row = store.getSession(id);
  if (row === null) return `DEVD_SESSION_ID ${id} is not a known session`;
  if (row.verifier === true && card !== undefined && filedBySession(store, card, row.session_id))
    return null;
  return mayActAs(row.role, "tl") || row.role === "planner"
    ? null
    : `an engineer session may not ${what} (${id})`;
}

/** True when the caller is the building Engineer of `card`: its own Engineer session, not a verifier or Tester. */
function buildingEngineer(store: Store, env: CliDeps["env"], card: string): boolean {
  const id = projectCallerId(env);
  const row = id === undefined || id === "" ? null : store.getSession(id);
  return (
    row !== null &&
    row.role === "engineer" &&
    row.verifier !== true &&
    row.tester !== true &&
    row.card_id === card
  );
}

/**
 * Whether this caller's edit is a correction of a live check by the building Engineer (true), or
 * an edit a TL, the EM or the owner may make (false); the refusal when the caller may do neither.
 */
async function editCaller(
  store: Store,
  open: OpenConnection,
  env: CliDeps["env"],
  at: {
    readonly id: string;
    readonly project: string;
    readonly description: string;
    readonly title: string | undefined;
  },
): Promise<Result<boolean, CardError>> {
  const refused = priorityRefusal(store, env, at.project, "edit a card", at.id);
  const correcting = refused !== null && buildingEngineer(store, env, at.id);
  if (refused !== null && !correcting) return err({ kind: "refused", detail: refused });
  const bad = correcting
    ? await engineerCorrectionRefusal(open, at.id, at.description, at.title)
    : null;
  if (bad !== null)
    return err({
      kind: "refused",
      detail: `${refused}; the building Engineer may change only the run, output or host of a live check: ${bad}`,
    });
  const fixture = await verifierFixtureRefusal(store, open, env, at.id);
  if (fixture !== null) return err(fixture);
  const outside = await writeRefusal(store, open, at.id);
  return outside === null ? ok(correcting) : err(outside);
}

/** Why an Engineer's edit is no correction of a live check, or null; reads the card text as it is now. */
async function engineerCorrectionRefusal(
  open: OpenConnection,
  id: string,
  description: string,
  title: string | undefined,
): Promise<string | null> {
  if (title !== undefined) return "the title may not change";
  const read = await readCard(open, id);
  if (!read.ok) return `the card text could not be read: ${describeCardError(read.error)}`;
  return correctionRefusal(read.value.description, description);
}

/**
 * Records the old and the new record of each corrected live check, and ends the PASS of the code
 * review that the old text had: the ship needs a new one.
 */
function recordCorrection(
  store: Store,
  card: string,
  text: { readonly before: string; readonly after: string },
  env: CliDeps["env"],
  correcting: boolean,
): void {
  if (!correcting) return;
  const a = readCriteria(text.before);
  const b = readCriteria(text.after);
  if (!a.ok || !b.ok) return;
  const session = projectCallerId(env) ?? "";
  for (const c of correctedChecks(a.value, b.value))
    store.appendEvent("rehearsal.correction", { card, session, ...c });
  const last = store.latestReviewVerdictForCard(card);
  if (last !== null) store.appendEvent("review.voided", { card, through_id: last.id });
}

/** True when this session filed the card itself: the store recorded it as the creator. */
function filedBySession(store: Store, card: string, session: string): boolean {
  return store.cardEventsOfKind(card, "card.created").some((e) => e.data.session === session);
}

/**
 * Why a verifier may not write the card now: it may write only a card it filed in its own run,
 * only while the card is in Backlog, and the only move it may make is to canceled.
 */
async function verifierFixtureRefusal(
  store: Store,
  open: OpenConnection,
  env: CliDeps["env"],
  card: string,
  move?: MoveState,
): Promise<CardError | null> {
  const id = projectCallerId(env);
  if (id === undefined || id === "") return null;
  const row = store.getSession(id);
  if (row?.verifier !== true) return null;
  const refuse = (detail: string): CardError => ({ kind: "refused", detail });
  if (!filedBySession(store, card, row.session_id))
    return refuse(`a verifier session may write only a card it filed itself (${card})`);
  if (move !== undefined && move !== "canceled")
    return refuse(`a verifier session may only cancel a card it filed (${card})`);
  const read = await open.tracker.card(trackerId(card));
  if (!read.ok) return trackerError(open, read.error);
  return read.value.state.type === "backlog"
    ? null
    : refuse(
        `a verifier session may write its card only in Backlog (${card} is in ${read.value.state.name})`,
      );
}

/** The running Engineer of this card shows its text: it has read the card's current stamp. */
function noteEngineerRead(
  store: Store,
  env: CliDeps["env"],
  card: string,
  text: { readonly title: string; readonly description: string },
): void {
  const id = projectCallerId(env);
  if (id === undefined || id === "") return;
  const row = store.getSession(id);
  if (row?.role !== "engineer" || row.card_id !== card) return;
  if (row.status === "running" || row.status === "waiting-in-hook")
    recordEngineerRead(store, card, text);
}

/**
 * The milestone a new card goes in: the named one, else the project's current one, checked
 * against the tracker before any card is made. Null when the project has none.
 */
export async function createMilestone(
  store: Store,
  open: OpenConnection,
  project: string,
  named: string | undefined,
): Promise<Result<string | null, CardError>> {
  // A card project other than the project's own has its own milestones: the configured
  // current milestone names one of the other project's.
  const { currentMilestone: _, ...rest } = open;
  const scoped = project === open.project ? open : { ...rest, project };
  const name = named !== undefined ? ok(named) : await resolveCurrentMilestone(scoped, store);
  if (!name.ok || name.value === null) return name;
  const exists = await checkMilestoneExists(open, project, name.value, named === undefined);
  return exists;
}

/**
 * `devd card set-milestone <id> <name>|--clear`. A wrong call or an engineer session is
 * refused (exit 1) before any request to the tracker.
 */
function parseSetMilestone(args: readonly string[], env: CliDeps["env"]): Parsed | string {
  const res = parseCommand(
    args,
    { ...OPTIONS, clear: { type: "boolean" } },
    Flags.extend({ clear: z.boolean().optional() }),
    z.tuple([CardRef]).rest(z.string().min(1)),
  );
  if (!res.ok) return res.error;
  const [id, ...names] = res.value.positionals;
  const { clear, ...flags } = res.value.flags;
  const [name] = names;
  const wrong =
    clear === true && names.length > 0
      ? "give a milestone name or --clear, not both"
      : clear !== true && names.length === 0
        ? "give a milestone name or --clear"
        : names.length > 1
          ? "give one milestone name; quote a name with spaces"
          : null;
  return {
    flags,
    action: async (cache, open) => {
      const refused = wrong ?? engineerRefusal(cache.store, env, "set a milestone");
      if (refused !== null) return err({ kind: "refused", detail: refused });
      const outside = await writeRefusal(cache.store, open, id);
      if (outside !== null) return err(outside);
      const card = await setCardMilestone(
        cache,
        open,
        id,
        clear === true ? null : (name ?? null),
        open.project,
      );
      if (!card.ok) return card;
      const milestone = card.value.milestone;
      return ok({ json: { id, milestone }, text: `${id} milestone: ${milestone ?? "none"}` });
    },
  };
}

/** Why this caller may not write in `project`, or null: an engineer, or a TL of another project. */
function priorityRefusal(
  store: Store,
  env: CliDeps["env"],
  project: string,
  what = "set a priority",
  card?: string,
): string | null {
  const refused = engineerRefusal(store, env, what, card);
  if (refused !== null) return refused;
  const id = projectCallerId(env);
  const row = id === undefined || id === "" ? null : store.getSession(id);
  return row?.role === "tl" && row.project !== project
    ? `a TL session writes only its own project (${row.project ?? "none"}), not ${project}`
    : null;
}

/** A failed read or write, with the card named (a not-found error names it already). */
function priorityFailure(open: OpenConnection, id: string, error: TrackerError): CardError {
  const failed = trackerError(open, error);
  return error.kind === "not-found"
    ? failed
    : { kind: "refused", detail: `${id}: ${describeCardError(failed)}` };
}

/** The refusal when the card is not in the project's `tracker_project`; null when it is. */
async function ownProjectRefusal(
  open: OpenConnection,
  id: string,
  own: string | undefined,
  project: string,
): Promise<CardError | null> {
  const found = await open.tracker.cardProject(trackerId(id));
  if (!found.ok) return priorityFailure(open, id, found.error);
  if (inProject(found.value, own)) return null;
  const where = found.value === null ? "no project" : `project ${found.value.id}`;
  return { kind: "refused", detail: `${id} is in ${where}, not in the project ${project}` };
}

/**
 * `devd card priority <id> <level> --project <p>`. The card must sit in the project's own
 * tracker project. A wrong call or a caller who may not write is refused before any
 * request to the tracker.
 */
function parsePriority(args: readonly string[], env: CliDeps["env"]): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([CardRef, z.enum(PRIORITY_LEVELS)]));
  if (!res.ok) return res.error;
  const [id, level] = res.value.positionals;
  const { flags } = res.value;
  const project = flags.project;
  if (project === undefined) return "a priority needs a project: give --project <name>";
  return {
    flags,
    setup: (config) =>
      trackerProjectSet(config.projects?.[project]) === undefined
        ? `set projects.${project}.tracker_project in the config`
        : null,
    action: async (cache, open, config) => {
      const refused = priorityRefusal(cache.store, env, project);
      if (refused !== null) return err({ kind: "refused", detail: refused });
      const outside = await writeRefusal(cache.store, open, id);
      if (outside !== null) return err(outside);
      // A project with a set was checked above; one without keeps its own project check.
      const wrong =
        open.projectSet === undefined
          ? await ownProjectRefusal(open, id, config.projects?.[project]?.tracker_project, project)
          : null;
      if (wrong !== null) return err(wrong);
      const set = await open.tracker.setPriority(trackerId(id), level);
      if (!set.ok) return err(priorityFailure(open, id, set.error));
      return ok({ json: { id, priority: level }, text: `${id} priority: ${level}` });
    },
  };
}

function blocksText(
  verb: "block" | "unblock",
  result: "written" | "unchanged",
  id: string,
  other: string,
): string {
  if (result === "unchanged") {
    return `${id} ${verb === "block" ? "already linked" : "not linked"} to block ${other}`;
  }
  return verb === "block" ? `${id} now blocks ${other}` : `${id} no longer blocks ${other}`;
}

/** Whether the card's project matches `tracker_project`, which holds a project id or name. */
function inProject(found: CardProject | null, own: string | undefined): boolean {
  return found !== null && own !== undefined && (found.id === own || found.name === own);
}

/** The first of `cards` that is not in the tracker project `own`, as a refusal; null if all are. */
async function outsideProject(
  open: OpenConnection,
  cards: readonly string[],
  own: string | undefined,
  project: string,
): Promise<CardError | null> {
  for (const card of cards) {
    const found = await open.tracker.cardProject(trackerId(card));
    if (!found.ok) return priorityFailure(open, card, found.error);
    if (!inProject(found.value, own)) {
      const where = found.value === null ? "no project" : `project ${found.value.id}`;
      return { kind: "refused", detail: `${card} is in ${where}, not in the project ${project}` };
    }
  }
  return null;
}

/** The line `card create` prints: the card, and a note when the project has no milestone. */
function createdText(card: CardView, milestone: string | null): string {
  const note = milestone === null ? "\nthe card has no milestone: the project has none" : "";
  return `${cardLine(card)}${note}`;
}

/** The tracker project of `project` in the config, or undefined. */
const own = (config: Config, project: string): string | undefined =>
  config.projects?.[project]?.tracker_project;

/** Writes "<blocker> blocks <card>" for each blocker; the refusal of the first failure, or null. */
async function linkBlockers(
  open: OpenConnection,
  card: string,
  blockers: readonly string[],
): Promise<CardError | null> {
  for (const blocker of blockers) {
    const linked = await open.tracker.addBlocks(trackerId(blocker), trackerId(card));
    if (!linked.ok) {
      const why = describeCardError(trackerError(open, linked.error));
      return {
        kind: "refused",
        detail: `${card} was created, but "${blocker} blocks ${card}" failed: ${why}`,
      };
    }
  }
  return null;
}

/**
 * `devd card block|unblock <id> --blocks <other> --project <p>`. Both cards must sit in the
 * project's own tracker project, checked before any write.
 */
function parseBlocks(
  verb: "block" | "unblock",
  args: readonly string[],
  env: CliDeps["env"],
): Parsed | string {
  const res = parseCommand(
    args,
    { ...OPTIONS, blocks: { type: "string" } },
    Flags.extend({ blocks: CardRef }),
    z.tuple([CardRef]),
  );
  if (!res.ok) return res.error;
  const [id] = res.value.positionals;
  const { blocks: other, ...flags } = res.value.flags;
  const project = flags.project;
  if (project === undefined) return `a ${verb} needs a project: give --project <name>`;
  if (id === other) return `${verb} needs two different cards, not ${id} twice`;
  return {
    flags,
    setup: (config) =>
      trackerProjectSet(config.projects?.[project]) === undefined
        ? `set projects.${project}.tracker_project in the config`
        : null,
    action: async (cache, open, config) => {
      const refused = priorityRefusal(cache.store, env, project, `${verb} cards`);
      if (refused !== null) return err({ kind: "refused", detail: refused });
      for (const card of [id, other]) {
        const refusal = await writeRefusal(cache.store, open, card);
        if (refusal !== null) return err(refusal);
      }
      const own = config.projects?.[project]?.tracker_project;
      const outside =
        open.projectSet === undefined
          ? await outsideProject(open, [id, other], own, project)
          : null;
      if (outside !== null) return err(outside);
      const done =
        verb === "block"
          ? await open.tracker.addBlocks(trackerId(id), trackerId(other))
          : await open.tracker.removeBlocks(trackerId(id), trackerId(other));
      if (!done.ok) return err(priorityFailure(open, id, done.error));
      const text = blocksText(verb, done.value, id, other);
      return ok({ json: { id, blocks: other, result: done.value }, text });
    },
  };
}

/** Why this caller may not change a pin list, or null: only an EM or TL session may. */
function pinRefusal(store: Store, env: CliDeps["env"]): string | null {
  const refused = handoffRefusal(store, env);
  if (refused !== null) return refused;
  const id = projectCallerId(env);
  if (id === undefined || id === "") return "only an EM or TL session may change the pin list";
  let row: ReturnType<Store["getSession"]>;
  try {
    row = store.getSession(id);
  } catch {
    return `session ${id} has a role devd does not know`;
  }
  if (row === null) return `DEVD_SESSION_ID ${id} is not a known session`;
  return mayActAs(row.role, "tl")
    ? null
    : `a ${row.role} session may not change the pin list (${id})`;
}

/** `devd card set-spec-rounds <id> <n>`: a whole number of 1 or more. */
function parseSetSpecRounds(args: readonly string[]): Parsed | string {
  const res = parseCommand(
    args,
    OPTIONS,
    Flags,
    z.tuple([z.string().refine(isCardRef, "not a card id"), z.string()]),
  );
  if (!res.ok) return res.error;
  const [card, text] = res.value.positionals;
  const rounds = /^[0-9]+$/.test(text) ? Number(text) : 0;
  if (!Number.isSafeInteger(rounds) || rounds < 1) return "<n> must be a whole number of 1 or more";
  return {
    flags: res.value.flags,
    specRounds: { card, rounds },
    action: async () =>
      err({ kind: "refused", detail: "card set-spec-rounds runs without a connection" }),
  };
}

/** Runs `card set-spec-rounds`. Only a call outside a session, the owner, may set the cap. */
function specRoundsCommand(
  set: { readonly card: string; readonly rounds: number },
  flags: Flags,
  config: Config,
  home: string,
  deps: CliDeps,
): number {
  const store = Store.openIn(home, config, deps.clock);
  if (!store.ok) {
    deps.err(`devd card: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const id = projectCallerId(deps.env);
    if (id !== undefined && id !== "") {
      deps.err("devd card: refused: only the owner may set a spec-round cap, not a session\n");
      return EXIT_FAIL;
    }
    // A config with no project of a connection knows no workspace: the id stays as typed.
    const known = Object.keys(config.projects ?? {}).some(
      (p) => projectNamespace(config, p) !== undefined,
    );
    const found = known
      ? resolveCardArg(config, store.value, deps, set.card, flags.project)
      : ok({ key: set.card });
    if (!found.ok) {
      deps.err(`devd card: ${found.error}\n`);
      return EXIT_USAGE;
    }
    const key = found.value.key;
    store.value.setCardSpecRounds(key, set.rounds);
    if (flags.json === true)
      deps.out(`${JSON.stringify({ card: key, spec_rounds: set.rounds })}\n`);
    else deps.out(`${key} spec rounds: ${set.rounds}\n`);
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}

/**
 * `devd card next <id>... | --clear`. The ids are parsed here; `pinCommand` checks the
 * caller's role first, then the ids against the tracker.
 */
function parseNext(args: readonly string[]): Parsed | string {
  const res = parseCommand(
    args,
    { ...OPTIONS, clear: { type: "boolean" } },
    Flags.extend({ clear: z.boolean().optional() }),
    z.array(LinearId),
  );
  if (!res.ok) return res.error;
  const ids = res.value.positionals;
  const { clear, ...flags } = res.value.flags;
  if (clear === true && ids.length > 0) return "give card ids or --clear, not both";
  if (clear !== true && ids.length === 0) return "give card ids or --clear";
  return {
    flags,
    pin: ids,
    action: async () => err({ kind: "refused", detail: "card next runs without a connection" }),
  };
}

/**
 * Runs `card next`. The role is checked before any key or tracker is read, so a session
 * without a key is refused (exit 1) like any other caller who may not. `--clear` needs no
 * tracker. Every id must be a distinct card of the project's own tracker project; one bad id
 * leaves the list as it was.
 */
async function pinCommand(
  parsed: Parsed,
  ids: readonly string[],
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<number> {
  const store = Store.openIn(home, config, deps.clock);
  if (!store.ok) {
    deps.err(`devd card: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  const fail = (code: number, text: string): number => {
    deps.err(`devd card: ${text}\n`);
    return code;
  };
  try {
    const refused = pinRefusal(store.value, deps.env);
    if (refused !== null) return fail(EXIT_FAIL, `refused: ${refused}`);
    const project = selectProject(config, parsed.flags.project);
    if (!project.ok) return fail(EXIT_USAGE, describeCardError(project.error));
    const repeated = ids.find((id, i) => ids.indexOf(id) !== i);
    if (repeated !== undefined) return fail(EXIT_FAIL, `refused: ${repeated} is given twice`);
    let keys: readonly string[] = ids;
    if (ids.length > 0) {
      // The caller is a TL or an EM here. An EM finds its key where a TL does.
      const env = { ...deps.env, DEVD_ROLE: "tl" };
      const open = openTlConnection(config, project.value, env, home, deps.tracker);
      if (!open.ok) return fail(EXIT_USAGE, describeCardError(open.error));
      const outside = await outsideProject(open.value, ids, open.value.project, project.value);
      if (outside !== null) return fail(EXIT_FAIL, describeCardError(outside));
      keys = ids.map((id) => keyIn(open.value, id));
    }
    store.value.replacePins(project.value, keys);
    const pinned =
      ids.length === 0 ? `pin list of ${project.value} cleared` : `pinned: ${ids.join(" ")}`;
    if (parsed.flags.json === true)
      deps.out(`${JSON.stringify({ project: project.value, pinned: ids })}\n`);
    else deps.out(`${pinned}\n`);
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}

/**
 * Why a forwarded or Engineer comment on `id` is refused, or null. The sender is the session
 * the call carries; it must be a known Engineer session assigned to `id`.
 */
function commentSenderRefusal(store: Store, env: CliDeps["env"], id: string): string | null {
  const sid = projectCallerId(env);
  if (sid === undefined || sid === "") return "a forwarded comment carries no session identity";
  const caller = callerOf(callerEnv(env), store);
  if (!caller.ok) return caller.error;
  const row = store.getSession(sid);
  if (row === null || row.role !== "engineer") return `session ${sid} is not an engineer session`;
  // A verifier may comment on a card it filed in its own run, as it may move it.
  if (row.verifier === true && filedBySession(store, id, row.session_id)) return null;
  return trackerIdOf(row.card_id ?? "") === trackerIdOf(id)
    ? null
    : `session ${sid} is assigned to ${trackerIdOf(row.card_id ?? "")}, not ${id}`;
}

/**
 * `devd card comment <id> <text> [--closeout]`. An Engineer session posts through HQ, which
 * holds the key: `--forwarded` marks the request a worker sends, and HQ checks its sender.
 */
function parseComment(args: readonly string[], env: CliDeps["env"]): Parsed | string {
  const res = parseCommand(
    args,
    { ...OPTIONS, closeout: { type: "boolean" }, forwarded: { type: "boolean" } },
    Flags.extend({ closeout: z.boolean().optional(), forwarded: z.boolean().optional() }),
    z.tuple([CardRef, z.string().min(1)]),
  );
  if (!res.ok) return res.error;
  const [id, body] = res.value.positionals;
  const { closeout, forwarded, ...flags } = res.value.flags;
  const tail = [
    ...(flags.project === undefined ? [] : ["--project", flags.project]),
    ...(flags.json === true ? ["--json"] : []),
  ];
  const asEngineer = (env.DEVD_ROLE ?? env.DEVD_HANDOFF_ROLE) === "engineer";
  const bound = forwarded === true || (closeout !== true && asEngineer);
  return {
    flags,
    ...(closeout === true
      ? { closeout: ["card", "comment", id, body, "--closeout", ...tail] }
      : {}),
    ...(closeout !== true && forwarded !== true && asEngineer
      ? { engineerForward: ["card", "comment", id, body, "--forwarded", ...tail] }
      : {}),
    ...(closeout === true || bound ? { keyFile: true } : {}),
    ...(closeout !== true && bound ? { sender: id } : {}),
    action: async (cache, open) => {
      const outside = await writeRefusal(cache.store, open, id, { started: true });
      if (outside !== null) return err(outside);
      if (closeout === true) {
        const posted = await closeoutComment(cache, open, id, body);
        // Only a posted comment is progress; a closeout that already exists is not.
        if (
          posted.ok &&
          z.looseObject({ commented: z.literal(true) }).safeParse(posted.value.json).success
        )
          cache.store.appendEvent("card.commented", { card: keyIn(open, id) });
        return posted;
      }
      const done = await commentCard(open, id, body);
      if (!done.ok) return done;
      cache.store.appendEvent("card.commented", { card: keyIn(open, id) });
      const json = { connection: open.name, id, commented: true };
      return ok({ json, text: `commented on ${id}` });
    },
  };
}

/**
 * The refusal of a card text that has a `Class of failure:` line and no valid `## Symptom` section,
 * with the section to add; null when the text is fine. Spec review runs the same read.
 */
function symptomShape(text: string): string | null {
  const found = symptomOf(text);
  if (found.kind !== "bad") return null;
  return `${found.message}\nadd this section:\n\n## Symptom\n\nquery: \`SELECT COUNT(*) FROM events WHERE kind = '<kind>' AND at > $now - 259200000\`\ntoday: <whole number>`;
}

/**
 * `devd card edit <id> --body-file <path> [--title <text>]`. An engineer session is refused
 * (exit 1) before any request to the tracker.
 */
function parseEdit(args: readonly string[], env: CliDeps["env"]): Parsed | string {
  const res = parseCommand(
    args,
    {
      ...OPTIONS,
      "body-file": { type: "string" },
      title: { type: "string" },
      decide: { type: "string" },
      answer: { type: "string" },
    },
    Flags.extend({
      "body-file": z.string().min(1),
      title: NewTitle.optional(),
      decide: z
        .string()
        .regex(/^O[1-9]\d*$/, "--decide names an open decision like O1")
        .optional(),
      answer: z.string().min(1).optional(),
    }).refine((f) => (f.decide === undefined) === (f.answer === undefined), {
      message: "--decide and --answer go together",
    }),
    z.tuple([CardRef]),
  );
  if (!res.ok) return res.error;
  const [id] = res.value.positionals;
  if (res.value.flags.project === undefined) {
    return "a card edit needs a project: give --project <name>";
  }
  const read = readBodyFile(res.value.flags["body-file"]);
  if (typeof read !== "string") return read.error;
  const { "body-file": _, title, decide, answer, ...flags } = res.value.flags;
  let description = read;
  if (decide !== undefined && answer !== undefined) {
    const closed = closeOpenDecision(read, decide, answer);
    if (!closed.ok) return closed.error;
    description = closed.value;
  }
  const shape = symptomShape(description);
  if (shape !== null) return shape;
  return {
    flags,
    action: async (cache, open) => {
      const caller = await editCaller(cache.store, open, env, {
        id,
        project: res.value.flags.project ?? "",
        description,
        title,
      });
      if (!caller.ok) return caller;
      const correcting = caller.value;
      const edited = await editCard(
        cache,
        open,
        id,
        {
          ...(title === undefined ? {} : { title }),
          description,
        },
        correcting,
      );
      if (!edited.ok) return edited;
      recordCorrection(
        cache.store,
        id,
        { before: edited.value.before.description, after: description },
        env,
        correcting,
      );
      recordCardEdit(
        cache.store,
        keyIn(open, id),
        { title: edited.value.card.title, description: edited.value.description },
        edited.value.before,
        { ...actorOf(cache.store, env), command: "card edit" },
      );
      const { card, backlogged, unchanged } = edited.value;
      const moved = backlogged
        ? `edited ${cardLine(card)}\nmoved to the backlog: a spec review must pass before the card is ready again`
        : `edited ${cardLine(card)}`;
      const head = unchanged
        ? `${moved}\nstored text equals the submitted text`
        : `${moved}\nstored text differs from the submitted text: review it with devd review spec --card ${id} --project ${res.value.flags.project}`;
      return ok({ json: { ...card, backlogged, stored_matches: unchanged }, text: head });
    },
  };
}

/** Where a new card came from, by its creator's role. */
function creationSource(actor: string): string {
  if (actor === "planner") return "planner";
  if (actor.startsWith("tl:")) return "TL follow-up";
  if (actor === "em") return "EM rewrite";
  if (actor === "owner") return "owner";
  return "unknown";
}

/**
 * Why a TL may not park the card: it lacks fields a spawn needs, and a park would hide that from
 * the ready-low pass. Also refuses a park with no project. Null when the caller is not a TL, the card has none, or the tracker does not know it.
 */
async function tlParkRefusal(
  store: Store,
  open: OpenConnection,
  config: Config,
  { project, by, id }: { project: string; by: string; id: string },
): Promise<string | null> {
  if (project === "") return "a park needs a project: give --project <name>";
  if (store.getSession(by)?.role !== "tl") return null;
  const read = await readCard(open, id);
  if (!read.ok && read.error.kind === "tracker" && read.error.error.kind === "not-found")
    return null;
  const description = read.ok
    ? read.value.description
    : store.latestCardText(keyIn(open, id))?.description;
  if (description === undefined) return `${id} could not be read to check its fields`;
  const gaps = storedCardGaps(config, store, project, keyIn(open, id), description);
  return gaps.length === 0
    ? null
    : `${id} is missing fields a spawn needs, so a TL cannot park it: ${gaps.join("; ")}. Groom them, or record a fact only the owner has: devd owner-need add ${id} "<what>" --kind <kind> --resource <name>`;
}

/** Why a park's `--after` card is no condition (itself, no such card, or unreadable now), or null. */
async function afterRefusal(
  open: OpenConnection,
  id: string,
  after: string | undefined,
): Promise<string | null> {
  if (after === undefined) return null;
  const none = `--after ${after} names no card to wait for`;
  if (after === id) return none;
  const read = await readCard(open, after);
  if (read.ok) return null;
  const gone = read.error.kind === "tracker" && read.error.error.kind === "not-found";
  return gone ? none : `--after ${after} could not be checked: ${describeCardError(read.error)}`;
}

/**
 * Why a park is refused: a card outside the project's tracker projects (first, before any
 * record), a caller that may not park, a TL's missing fields, or an `--after` that is no condition.
 */
async function parkRefusal(
  cache: CardCache,
  open: OpenConnection,
  config: Config,
  env: CliDeps["env"],
  at: { project: string; by: string; id: string; after: string | undefined },
): Promise<CardError | null> {
  const caller = engineerRefusal(cache.store, env, "park a card");
  if (caller !== null) return { kind: "refused", detail: caller };
  const outside = await writeRefusal(cache.store, open, at.id);
  if (outside !== null) return outside;
  const why =
    (await tlParkRefusal(cache.store, open, config, at)) ??
    (await afterRefusal(open, at.id, at.after));
  return why === null ? null : { kind: "refused", detail: why };
}

/**
 * The role and end a park records, or the refusal text. A call outside a session is the owner;
 * a session needs a role that may park. A non-owner park ends by 24 hours unless `--until` says
 * otherwise, and by at most 7 days.
 */
function parkTerms(
  cache: CardCache,
  env: CliDeps["env"],
  by: string,
  given: number | null,
  check: string | undefined,
): { role: string; at: number | null } | string {
  if (!projectCallerId(env)) {
    return check === undefined ? { role: "owner", at: given } : "an owner park takes no --check";
  }
  const role = cache.store.getSession(by)?.role ?? "";
  if (!PARK_ROLES.includes(role))
    return `${by} has no role that may park a card (${PARK_ROLES.join(", ")})`;
  const now = cache.clock.now();
  const at = given ?? now + DEFAULT_PARK_MS;
  return at > now + MAX_PARK_MS ? "--until may be at most 7 days from now" : { role, at };
}

function parkResult(
  id: string,
  p: {
    reason: string;
    by: string;
    role: string;
    at: number | null;
    after: string | undefined;
    check: string | undefined;
  },
) {
  const end = p.at === null ? null : new Date(p.at).toISOString();
  const { reason, by, role } = p;
  return {
    json: {
      id,
      parked: true,
      reason,
      by,
      role,
      until: end,
      after: p.after ?? null,
      check: p.check ?? null,
    },
    text: `parked ${id} by ${role} ${by}${end === null ? "" : ` until ${end}`}${p.after === undefined ? "" : ` after ${p.after}`}`,
  };
}

/** `devd card park <id> --reason <text> [--until <ISO time>]`: a TL or EM sets a structured park. */
function parsePark(args: readonly string[], env: CliDeps["env"]): Parsed | string {
  const res = parseCommand(
    args,
    {
      ...OPTIONS,
      reason: { type: "string" },
      until: { type: "string" },
      after: { type: "string" },
      check: { type: "string" },
    },
    Flags.extend({
      reason: z.string().min(1),
      until: z.string().min(1).optional(),
      after: LinearId.optional(),
      check: z.string().min(1).optional(),
    }),
    z.tuple([CardRef]),
  );
  if (!res.ok) return res.error;
  const [id] = res.value.positionals;
  const { reason, until, after, check, ...flags } = res.value.flags;
  const given = until === undefined ? null : Date.parse(until);
  if (given !== null && Number.isNaN(given))
    return `--until must be a date and time, got "${until}"`;
  if (check !== undefined && !isParkCheck(check))
    return `--check "${check}" is no check; the checks are ${PARK_CHECKS.join(", ")}`;
  return {
    flags,
    action: async (cache, open, config) => {
      const by = projectCallerId(env) || "operator";
      const project = open.devdProject ?? flags.project ?? "";
      const refused = await parkRefusal(cache, open, config, env, { project, by, id, after });
      if (refused !== null) return err(refused);
      const terms = parkTerms(cache, env, by, given, check);
      if (typeof terms === "string") return err({ kind: "refused", detail: terms });
      const { role, at } = terms;
      recordPark(cache.store, {
        card: keyIn(open, id),
        project,
        reason,
        by,
        until: at,
        role,
        ...(check === undefined ? {} : { check }),
        ...(after === undefined ? {} : { after }),
      });
      return ok(parkResult(id, { reason, by, role, at, after, check }));
    },
  };
}

/** `devd card unpark <id>`: only a TL or EM lifts a park; nothing lifts it by itself. */
function parseUnpark(args: readonly string[], env: CliDeps["env"]): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([CardRef]));
  if (!res.ok) return res.error;
  const [id] = res.value.positionals;
  return {
    flags: res.value.flags,
    action: async (cache, open) => {
      const refused = engineerRefusal(cache.store, env, "unpark a card");
      if (refused !== null) return err({ kind: "refused", detail: refused });
      const outside = await writeRefusal(cache.store, open, id);
      if (outside !== null) return err(outside);
      const project = open.devdProject ?? res.value.flags.project ?? "";
      const key = keyIn(open, id);
      const park = activeParks(cache.store, project).get(key);
      if (park === undefined)
        return err({ kind: "refused", detail: `${id} has no park in project "${project}"` });
      const caller = projectCallerId(env) || "operator";
      const lifted = unparkRefusal(cache.store, caller, park, project);
      if (lifted !== null) return err({ kind: "refused", detail: lifted });
      recordUnpark(cache.store, key, project, caller);
      return ok({ json: { id, parked: false }, text: `unparked ${id}` });
    },
  };
}

/** `card show` of a Todo card the tick skipped: adds the newest skip reason of this project to the line and the JSON. */
function showWithSkip(store: Store, project: string | undefined, card: CardView, key: string) {
  const held = store.baseRedHoldOf(key);
  if (held !== null) {
    return ok({
      json: { ...card, held: { reason: MAIN_RED_HOLD, incident: incidentId(held) } },
      text: `${cardShowLine(card)}\nheld: ${holdText(held)}`,
    });
  }
  const last =
    card.state === "Todo" && project !== undefined
      ? store.latestNotStarted(project, [card.id]).get(card.id)
      : undefined;
  if (last === undefined) return ok({ json: card, text: cardShowLine(card) });
  const { reason } = last;
  // "none" marks a card that was blocked and is free again: nothing to show.
  if (reason === "none") return ok({ json: card, text: cardShowLine(card) });
  const at = new Date(last.at).toISOString();
  const head = last.head === undefined ? "" : `; head ${last.head}`;
  const cond = last.condition === undefined ? "" : `; clears when ${last.condition}`;
  return ok({
    json: {
      ...card,
      not_started: {
        reason,
        at,
        ...(last.head === undefined ? {} : { head: last.head }),
        ...(last.condition === undefined ? {} : { condition: last.condition }),
      },
    },
    text: `${cardShowLine(card)}\nnot started: ${reason}${head}${cond} (last skip at ${at})`,
  });
}

/** Moves a card to a stage other than Done: its stored stage changes, then the tracker is told. */
async function moveOpenStage(
  cache: CardCache,
  open: OpenConnection,
  id: string,
  state: Exclude<z.infer<typeof MoveState>, "done">,
): Promise<Result<CardView, CardError>> {
  // A person's move ends the restore record of a card that an edit sent to Backlog.
  voidEditBacklog(cache.store, keyIn(open, id));
  if (state === "backlog") return moveToBacklog(cache, open, id, "card move");
  const to = state === "ready" ? "todo" : state;
  // An explicit move to ready compares the target with the stage last written to the tracker, not
  // with devd's own stage, so a written `backlog` is overridden and ready is sent again.
  const resend =
    to === "todo" && cache.store.cardTrackerRow(keyIn(open, id))?.written_stage !== "todo";
  const moved = await moveStage(cache, open, id, to, "card move", {
    extra: { actor: "cli" },
    guard: () => (to === "todo" ? liveEngineerRefusal(cache, open, id) : null),
    ...(resend ? { force: true } : {}),
  });
  if (typeof moved.failure === "object" && moved.failure !== null) return err(moved.failure);
  if (to !== "todo") return moved.view === null ? viewOfCard(cache, open, id) : ok(moved.view);
  return readBackReady(cache, open, id, moved.view);
}

/**
 * Reads the card once after a move to ready, without caching it, so the read changes no stage. Both devd's stage and the tracker's must show ready;
 * else the refusal names both and the park state.
 */
async function readBackReady(
  cache: CardCache,
  open: OpenConnection,
  id: string,
  view: CardView | null,
): Promise<Result<CardView, CardError>> {
  const read = await readCard(open, id);
  if (!read.ok) return read;
  const key = keyIn(open, id);
  const devd = cache.store.cardStage(key);
  const tracker = stageOfName(read.value.state.name, {
    ...DEFAULT_STAGE_NAMES,
    ...open.connection.states,
  });
  if (devd === "todo" && tracker === "todo")
    return view === null ? viewOfCard(cache, open, id) : ok(view);
  const park =
    open.devdProject === undefined ? null : cache.store.latestParkEvent(key, open.devdProject);
  const why = typeof park?.data.reason === "string" ? park.data.reason : "no reason recorded";
  const parked = park?.kind === "card.parked" ? `yes, ${why}` : "no";
  return err({
    kind: "refused",
    detail: `${id} is ${STAGE_LABEL[devd]} in devd and ${read.value.state.name} in the tracker; parked: ${parked}`,
  });
}

async function executeMove(
  cache: CardCache,
  open: OpenConnection,
  id: string,
  state: z.infer<typeof MoveState>,
  env: CliDeps["env"],
  reason: string | undefined,
): Promise<Result<CardView, CardError>> {
  if (state !== "done") return moveOpenStage(cache, open, id, state);
  const caller = callerOf(env, cache.store);
  if (!caller.ok) return err({ kind: "refused", detail: caller.error });
  const actor = caller.value.from === "owner" ? "cli" : caller.value.from;
  if (reason !== undefined) {
    const row = cache.store.getSession(actor);
    if (row !== null && row.role !== "tl" && !isEmRole(row.role))
      return err({ kind: "refused", detail: "only a manager or operator may override Done" });
    recordOverride(cache.store, keyIn(open, id), open.name, actor, reason);
  }
  const key = keyIn(open, id);
  // A card that rests on its merge and the checks of the merged head is accepted as such.
  const merged =
    reason === undefined &&
    mergeOnlyHolds(cache.store, key, {
      noEnvironmentNow: () => noEnvironmentNow({}, cache.store, key),
    });
  return accept(cache, open, key, reason !== undefined ? "decision" : merged ? "merged" : "tick", {
    actor,
    cause: "card move",
    noEnvironmentNow: merged,
  });
}

function parseMove(args: readonly string[], env: CliDeps["env"]): Parsed | string {
  const res = parseCommand(
    args,
    { ...OPTIONS, override: { type: "boolean" }, reason: { type: "string" } },
    Flags.extend({
      override: z.boolean().optional(),
      reason: z.string().trim().min(1).optional(),
    }),
    z.tuple([CardRef, MoveState]),
  );
  if (!res.ok) return res.error;
  const [id, state] = res.value.positionals;
  const override = res.value.flags.override === true;
  if (override && (!res.value.flags.reason || state !== "done"))
    return "--override requires state done and --reason <text>";
  if (!override && res.value.flags.reason !== undefined) return "--reason requires --override";
  return {
    flags: res.value.flags,
    action: async (cache, open) => {
      const own = await verifierFixtureRefusal(cache.store, open, env, id, state);
      if (own !== null) return err(own);
      const outside = await writeRefusal(cache.store, open, id, { started: true });
      if (outside !== null) return err(outside);
      const card = await executeMove(
        cache,
        open,
        id,
        state,
        env,
        override ? res.value.flags.reason : undefined,
      );
      return card.ok ? ok({ json: card.value, text: cardLine(card.value) }) : card;
    },
  };
}

/**
 * `devd card show <id> [--body]`. An Engineer session on a worker holds no key, so HQ reads
 * the card for it: `--forwarded` marks the request a worker sends, and HQ checks its sender.
 */
function parseShow(args: readonly string[], env: CliDeps["env"]): Parsed | string {
  const res = parseCommand(
    args,
    { ...OPTIONS, body: { type: "boolean" }, forwarded: { type: "boolean" } },
    Flags.extend({ body: z.boolean().optional(), forwarded: z.boolean().optional() }),
    z.tuple([CardRef]),
  );
  if (!res.ok) return res.error;
  const [id] = res.value.positionals;
  const { body, forwarded, ...flags } = res.value.flags;
  const forward = forwarded !== true && (env.DEVD_ROLE ?? env.DEVD_HANDOFF_ROLE) === "engineer";
  const sent = [
    "card",
    "show",
    id,
    "--forwarded",
    ...(flags.project === undefined ? [] : ["--project", flags.project]),
  ];
  const route: Pick<Parsed, "bodyForward" | "engineerForward" | "keyFile" | "sender"> = !forward
    ? forwarded === true
      ? { keyFile: true, sender: id }
      : {}
    : body === true
      ? { bodyForward: { id, argv: [...sent, "--body", "--json"] } }
      : { engineerForward: [...sent, ...(flags.json === true ? ["--json"] : [])] };
  return {
    flags,
    ...route,
    action: async (cache, open) => {
      if (body !== true) {
        const card = await showCard(cache, open, id);
        return card.ok
          ? showWithSkip(cache.store, open.project ?? flags.project, card.value, keyIn(open, id))
          : card;
      }
      const card = await showCardBody(cache, open, id);
      if (!card.ok) return card;
      if (cache.readOnly !== true) noteEngineerRead(cache.store, env, keyIn(open, id), card.value);
      return ok({ json: card.value, text: cardBodyText(card.value), verbatim: true });
    },
  };
}

/**
 * `devd card propose <id> --body-file <path> --reason <text>`. An Engineer session on a worker
 * forwards it to HQ with the text in `--body-text`; HQ checks that the sender is the card's Engineer.
 */
function parsePropose(args: readonly string[], env: CliDeps["env"]): Parsed | string {
  const res = parseCommand(
    args,
    {
      ...OPTIONS,
      "body-file": { type: "string" },
      "body-text": { type: "string" },
      reason: { type: "string" },
      forwarded: { type: "boolean" },
    },
    Flags.extend({
      "body-file": z.string().min(1).optional(),
      "body-text": z.string().min(1).optional(),
      reason: z.string().min(1),
      forwarded: z.boolean().optional(),
    }),
    z.tuple([CardRef]),
  );
  if (!res.ok) return res.error;
  const [id] = res.value.positionals;
  const { "body-file": file, "body-text": text, reason, forwarded, ...flags } = res.value.flags;
  let body = text;
  if (body === undefined) {
    if (file === undefined) return "a proposal needs --body-file <path>";
    const read = readBodyFile(file);
    if (typeof read !== "string") return read.error;
    body = read;
  }
  const text2 = body;
  const asEngineer = (env.DEVD_ROLE ?? env.DEVD_HANDOFF_ROLE) === "engineer";
  const tail = [
    ...(flags.project === undefined ? [] : ["--project", flags.project]),
    ...(flags.json === true ? ["--json"] : []),
  ];
  return {
    flags,
    ...(forwarded !== true && asEngineer
      ? {
          engineerForward: [
            "card",
            "propose",
            id,
            "--body-text",
            text2,
            "--reason",
            reason,
            "--forwarded",
            ...tail,
          ],
        }
      : {}),
    ...(forwarded === true || asEngineer ? { keyFile: true, sender: id } : {}),
    action: (cache, open) =>
      proposeAction(
        cache,
        open,
        id,
        text2,
        reason,
        commentSenderRefusal(cache.store, env, id),
        env,
      ),
  };
}

const ProposalId = z.coerce.number().int().positive();

/** Accept can select the evidence environment for the proposed draft. */
function parseAnswer(
  name: "accept" | "reject",
  args: readonly string[],
  deps: CliDeps,
  review: SpecReview | undefined,
): Parsed | string {
  const res = parseCommand(
    args,
    { ...OPTIONS, reason: { type: "string" }, "evidence-env": { type: "string" } },
    Flags.extend({
      reason: z.string().min(1).optional(),
      "evidence-env": z.string().min(1).optional(),
    }),
    z.tuple([ProposalId]),
  );
  if (!res.ok) return res.error;
  const [proposal] = res.value.positionals;
  const { reason, "evidence-env": environment, ...flags } = res.value.flags;
  if (name === "reject" && reason === undefined) return "a rejection needs --reason <text>";
  if (name === "reject" && environment !== undefined) return "reject takes no --evidence-env";
  if (name === "accept" && reason !== undefined) return "accept takes no --reason";
  const env = deps.env;
  return {
    flags,
    action: async (cache, open, config) => {
      const identity = engineerRefusal(cache.store, env, "answer a proposal");
      if (name === "reject")
        return rejectAction(cache, open, env, proposal, reason ?? "", identity);
      return acceptAction(
        cache,
        open,
        config,
        devdHome(env),
        { deps, review },
        proposal,
        identity,
        environment,
      );
    },
  };
}

function parseSubcommand(
  name: string,
  args: readonly string[],
  env: CliDeps["env"],
  deps: CliDeps,
  review: SpecReview | undefined,
): Parsed | string {
  switch (name) {
    case "propose":
      return parsePropose(args, env);
    case "accept":
    case "reject":
      return parseAnswer(name, args, deps, review);
    case "list":
      return parseList(args);
    case "show":
      return parseShow(args, env);
    case "set-milestone":
      return parseSetMilestone(args, env);
    case "move":
      return parseMove(args, env);
    case "comment":
      return parseComment(args, env);
    case "create": {
      const res = parseCommand(
        args,
        {
          ...OPTIONS,
          "body-file": { type: "string" },
          type: { type: "string" },
          priority: { type: "string" },
          milestone: { type: "string" },
          parent: { type: "string" },
          "blocked-by": { type: "string", multiple: true },
        },
        Flags.extend({
          "body-file": z.string().min(1),
          parent: LinearId.optional(),
          milestone: z.string().min(1).optional(),
          "blocked-by": z.array(LinearId).optional(),
          type: z.enum(["bug", "feature"]).optional(),
          priority: z.enum(["urgent", "high", "medium", "low"]).optional(),
        }),
        z.tuple([NewTitle]),
      );
      if (!res.ok) return res.error;
      const [title] = res.value.positionals;
      const project = res.value.flags.project;
      if (project === undefined) {
        return "a card needs a project: give --project <name>";
      }
      const { type: kind, priority } = res.value.flags;
      if (kind === undefined) return "a card needs a type: give --type bug or --type feature";
      if (priority === undefined) {
        return "a card needs a priority: give --priority urgent, high, medium or low";
      }
      const path = res.value.flags["body-file"];
      const description = readBodyFile(path);
      if (typeof description !== "string") return description.error;
      const shape = symptomShape(description);
      if (shape !== null) return shape;
      const {
        "body-file": _,
        type: _t,
        priority: _p,
        milestone: named,
        parent,
        "blocked-by": blockedBy,
        ...flags
      } = res.value.flags;
      const blockers = [...new Set(blockedBy ?? [])];
      return {
        flags,
        setup: (config) =>
          blockers.length > 0 && own(config, project) === undefined
            ? `set projects.${project}.tracker_project in the config`
            : null,
        action: async (cache, open, config) => {
          const target = await newCardTarget(
            open,
            cardProject(open, open.project, project),
            parent,
          );
          if (!target.ok) return target;
          const inProject = target.value.project;
          // Every blocker is checked before the card is written: one bad id fails the create.
          const outside = await outsideProject(open, blockers, own(config, project), project);
          if (outside !== null) return err(outside);
          const milestone = await createMilestone(cache.store, open, inProject, named);
          if (!milestone.ok) return milestone;
          const card = await createCard(cache, open, {
            title,
            description,
            project: inProject,
            milestone: milestone.value,
            kind,
            priority,
            ...teamAndParent(target.value),
          });
          if (!card.ok) return card;
          const linked = await linkBlockers(open, card.value.id, blockers);
          if (linked !== null) return err(linked);
          const who = actorOf(cache.store, env);
          cache.store.appendEvent("card.created", {
            card: card.value.id,
            actor: who.actor,
            session: who.session,
            source: creationSource(who.actor),
          });
          return ok({ json: card.value, text: createdText(card.value, milestone.value) });
        },
      };
    }
    case "edit":
      return parseEdit(args, env);
    case "next":
      return parseNext(args);
    case "set-spec-rounds":
      return parseSetSpecRounds(args);
    case "priority":
      return parsePriority(args, env);
    case "park":
      return parsePark(args, env);
    case "unpark":
      return parseUnpark(args, env);
    case "block":
    case "unblock":
      return parseBlocks(name, args, env);
    default:
      return `unknown subcommand "${name}"`;
  }
}

/** The longest a closeout call to HQ may take. */
const HQ_CLOSEOUT_MS = 30_000;

/**
 * Runs the closeout on HQ for a session on a worker. HQ holds the key; the session and
 * this call carry none.
 */
async function closeoutOnHq(call: HqCall, argv: readonly string[], deps: CliDeps): Promise<number> {
  const res = await call(argv, { timeoutMs: HQ_CLOSEOUT_MS });
  if (!res.ok) {
    deps.err(`devd card: ${describeHqError(res.error)}\n`);
    return EXIT_FAIL;
  }
  if (res.value.stdout !== "") deps.out(res.value.stdout);
  if (res.value.stderr !== "") deps.err(res.value.stderr);
  return res.value.exitCode ?? EXIT_FAIL;
}

/** For a closeout run in a session on a worker: the call that HQ runs; null otherwise. */
function forwardCloseout(parsed: Parsed, deps: CliDeps): Promise<number> | null {
  const argv = parsed.closeout ?? parsed.engineerForward;
  const hq = argv === undefined ? null : hqCallOf(deps);
  return hq === null || argv === undefined ? null : closeoutOnHq(hq, argv, deps);
}

/** The card HQ prints for a forwarded `show --body --json`. */
const ForwardedBody = z.looseObject({
  connection: z.string().min(1),
  id: z.string().min(1),
  state: z.string(),
  project: z.string().nullable(),
  milestone: z.string().nullable(),
  title: z.string(),
  description: z.string(),
  comments: z.array(z.string()),
});

/** HQ's stdout as a card; null when it is not one. */
function forwardedCard(stdout: string): z.infer<typeof ForwardedBody> | null {
  try {
    const card = ForwardedBody.safeParse(JSON.parse(stdout));
    return card.success ? card.data : null;
  } catch {
    return null;
  }
}

/** Replaces the saved text of the card with the one HQ read; the exit code on failure. */
function saveForwarded(
  card: z.infer<typeof ForwardedBody>,
  config: Config,
  home: string,
  deps: CliDeps,
): number | null {
  // Under `DEVD_READ_ONLY=1` a read saves nothing, as a local `show --body` does.
  if (deps.env.DEVD_READ_ONLY === "1") return null;
  const store = Store.openIn(home, config, deps.clock);
  if (!store.ok) {
    deps.err(`devd card: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const { id, connection, title, description } = card;
    store.value.saveCardText({
      card_id: storedKey(config, connection, id),
      connection,
      title,
      description,
      saved_at: deps.clock.now(),
    });
    noteEngineerRead(store.value, deps.env, storedKey(config, connection, id), card);
    return null;
  } finally {
    store.value.close();
  }
}

/**
 * `show --body` in an Engineer session on a worker: HQ reads the card, and its text replaces
 * the worker's saved copy, which `devd review` and `devd pmv` judge. Null when HQ is this host.
 */
function forwardBody(
  parsed: Parsed,
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<number> | null {
  const sent = parsed.bodyForward;
  const hq = sent === undefined ? null : hqCallOf(deps);
  if (hq === null || sent === undefined) return null;
  return (async () => {
    const res = await hq(sent.argv, { timeoutMs: HQ_CLOSEOUT_MS });
    if (!res.ok) {
      deps.err(`devd card: ${describeHqError(res.error)}\n`);
      return EXIT_FAIL;
    }
    if (res.value.stderr !== "") deps.err(res.value.stderr);
    if (res.value.exitCode !== 0) return res.value.exitCode ?? EXIT_FAIL;
    const card = forwardedCard(res.value.stdout);
    if (card === null || card.id !== sent.id) {
      deps.err(`devd card: HQ's reply for ${sent.id} is not that card\n`);
      return EXIT_FAIL;
    }
    const failed = saveForwarded(card, config, home, deps);
    if (failed !== null) return failed;
    if (parsed.flags.json === true) deps.out(res.value.stdout);
    else deps.out(cardBodyText(card));
    return EXIT_OK;
  })();
}

/** The longest the HQ read of `refreshSessionCard` may take. */
export const REFRESH_CARD_MS = 15_000;

/**
 * In an Engineer session on a worker: replaces the saved text of the session's card with the
 * tracker text that HQ reads. One HQ call; under `DEVD_READ_ONLY=1` HQ saves nothing and
 * records no read. A failure writes one warning line, and the saved text stays in use.
 */
export async function refreshSessionCard(deps: CliDeps): Promise<void> {
  const card = deps.env.DEVD_CARD ?? "";
  if (card === "" || deps.env.DEVD_ROLE !== "engineer" || deps.env.DEVD_READ_ONLY === "1") return;
  const hq = hqCallOf(deps);
  if (hq === null) return;
  const failure = await refreshFrom(hq, card, deps).catch((e: unknown) => String(e));
  if (failure !== null)
    deps.err(
      `devd: warning: could not refresh card ${card} from HQ (${failure.replace(/\s+/g, " ").trim()}); using the saved text\n`,
    );
}

/** The failure of one refresh, or null when the tracker text is saved. */
async function refreshFrom(hq: HqCall, card: string, deps: CliDeps): Promise<string | null> {
  const argv = ["card", "show", card, "--forwarded", "--body", "--json"];
  const res = await hq(argv, { timeoutMs: REFRESH_CARD_MS, env: { DEVD_READ_ONLY: "1" } });
  if (!res.ok) return describeHqError(res.error);
  if (res.value.exitCode !== 0) return `HQ exited ${res.value.exitCode ?? "without a code"}`;
  const got = forwardedCard(res.value.stdout);
  if (got === null || trackerIdOf(got.id) !== trackerIdOf(card))
    return `HQ's reply for ${card} is not that card`;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return describeConfigError(config.error);
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) return describeStoreError(store.error);
  try {
    const { id, connection, title, description } = got;
    store.value.saveCardText({
      card_id: storedKey(config.value, connection, id),
      connection,
      title,
      description,
      saved_at: deps.clock.now(),
    });
    return null;
  } finally {
    store.value.close();
  }
}

/**
 * The calls that end before a tracker connection opens: a pin change, a forwarded call, and a
 * call whose sender HQ refuses.
 */
function runWithoutConnection(
  parsed: Parsed,
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<number> | null {
  if (parsed.pin !== undefined) return pinCommand(parsed, parsed.pin, config, home, deps);
  if (parsed.specRounds !== undefined)
    return Promise.resolve(specRoundsCommand(parsed.specRounds, parsed.flags, config, home, deps));
  const forwarded = forwardCloseout(parsed, deps) ?? forwardBody(parsed, config, home, deps);
  if (forwarded !== null) return forwarded;
  const refused = senderRefused(parsed, config, home, deps);
  return refused === null ? null : Promise.resolve(refused);
}

/** The exit code when the call's sender may not have HQ serve it; null when it may. */
function senderRefused(parsed: Parsed, config: Config, home: string, deps: CliDeps): number | null {
  if (parsed.sender === undefined) return null;
  const store = Store.openIn(home, config, deps.clock);
  if (!store.ok) {
    deps.err(`devd card: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const detail = commentSenderRefusal(store.value, deps.env, parsed.sender);
    if (detail === null) return null;
    deps.err(`devd card: ${describeCardError({ kind: "refused", detail })}\n`);
    return EXIT_FAIL;
  } finally {
    store.value.close();
  }
}

/** The config, or the exit code when it is unreadable or incomplete for this call. */
function readConfig(parsed: Parsed, home: string, deps: CliDeps): Config | number {
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const unset = parsed.setup?.(config.value);
  if (unset === undefined || unset === null) return config.value;
  deps.err(`devd card: ${unset}\n`);
  return EXIT_USAGE;
}

function openFor(
  parsed: Parsed,
  config: Config,
  deps: CliDeps,
  home: string,
): Result<OpenConnection, CardError> {
  const { project } = parsed.flags;
  if (parsed.keyFile !== undefined)
    return openKeyFileConnection(config, project, home, deps.tracker);
  const verifier = isVerifierCaller(config, deps, home) ? true : undefined;
  return openTlConnection(config, project, deps.env, home, deps.tracker, verifier);
}

function parseInferredCard(
  name: string,
  args: readonly string[],
  deps: CliDeps,
  review: SpecReview | undefined,
): Parsed | string {
  const inferred = withSessionProject(args, deps);
  return inferred.error ?? parseSubcommand(name, inferred.args, deps.env, deps, review);
}

/** The subcommands whose first argument is the card they act on. */
const CARD_FIRST = new Set([
  "park",
  "unpark",
  "show",
  "move",
  "comment",
  "set-milestone",
  "priority",
  "block",
  "unblock",
  "edit",
  "propose",
]);

/**
 * `block` and `unblock` name a second card in `--blocks`. It resolves like the first, under the
 * same project, and must be of the same workspace: the tracker call links two cards of one.
 */
function otherCardArgs(
  name: string,
  args: readonly string[],
  config: Config,
  store: Store,
  deps: CliDeps,
  project: string,
  first: { key: string },
): readonly string[] | string {
  const at = args.indexOf("--blocks") + 1;
  const ref = args[at];
  if ((name !== "block" && name !== "unblock") || at === 0 || ref === undefined) return args;
  const found = resolveCardArg(config, store, deps, ref, project);
  if (!found.ok) return found.error;
  if (parseCardKey(found.value.key)?.namespace !== parseCardKey(first.key)?.namespace)
    return `${found.value.key} is of another workspace than ${first.key}`;
  return args.map((a, i) => (i === at ? trackerIdOf(found.value.key) : a));
}

/**
 * D4: the first argument of a card subcommand becomes a key, and `--project` the project that
 * serves it. An ambiguous or foreign card is refused here, before any tracker call or write.
 */
function resolveCardPositional(
  name: string,
  args: readonly string[],
  deps: CliDeps,
): readonly string[] | string {
  const at = args.findIndex((a) => !a.startsWith("--"));
  const ref = args[at];
  if (!CARD_FIRST.has(name) || ref === undefined || !isCardRef(ref)) return args;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return args;
  const flag = args.indexOf("--project");
  const flagProject = flag >= 0 ? args[flag + 1] : undefined;
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) return describeStoreError(store.error);
  try {
    const found = resolveCardArg(config.value, store.value, deps, ref, flagProject);
    if (!found.ok) return found.error;
    const project = flagProject ?? found.value.project;
    const other = otherCardArgs(name, args, config.value, store.value, deps, project, found.value);
    if (typeof other === "string") return other;
    // A proposal is stored under the full key; every other command gets the tracker id.
    const shown = name === "propose" ? found.value.key : undefined;
    const out = other.map((a, i) => (i === at ? (shown ?? trackerIdOf(found.value.key)) : a));
    return flagProject === undefined ? [...out, "--project", found.value.project] : out;
  } finally {
    store.value.close();
  }
}

/** The key a saved card text is stored under: the workspace of its connection plus its id. */
function storedKey(config: Config, connection: string, id: string): string {
  const namespace = namespaceOf(config, connection);
  return namespace === undefined || parseCardKey(id) !== null || !LinearId.safeParse(id).success
    ? id
    : cardKey(namespace, id);
}

/** The card cache of one call: under `DEVD_READ_ONLY=1` a read caches nothing. */
function cacheOf(store: Store, deps: CliDeps): CardCache {
  const readOnly = deps.env.DEVD_READ_ONLY === "1";
  return { store, clock: deps.clock, ...(readOnly ? { readOnly } : {}) };
}

/**
 * `devd card list|show|move|comment|create|edit`. Every read goes to the tracker of the selected
 * project's connection; what it returns replaces the cached card.
 */
export async function cardCommand(
  args: readonly string[],
  deps: CliDeps,
  review?: SpecReview,
): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const resolved = resolveCardPositional(name, rest, deps);
  if (typeof resolved === "string") {
    deps.err(`devd card: ${resolved}\n`);
    return EXIT_USAGE;
  }
  const parsed = parseInferredCard(name, resolved, deps, review);
  if (typeof parsed === "string") {
    deps.err(`devd card: ${parsed}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = readConfig(parsed, home, deps);
  if (typeof config === "number") return config;
  const forwarded = runWithoutConnection(parsed, config, home, deps);
  if (forwarded !== null) return forwarded;
  const open = openFor(parsed, config, deps, home);
  if (!open.ok) {
    deps.err(`devd card: ${describeCardError(open.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config, deps.clock);
  if (!store.ok) {
    deps.err(`devd card: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const res = await parsed.action(cacheOf(store.value, deps), open.value, config);
    if (!res.ok) {
      deps.err(`devd card: ${describeCardError(res.error)}\n`);
      return isSetupError(res.error) ? EXIT_USAGE : EXIT_FAIL;
    }
    if (parsed.flags.json === true) deps.out(`${JSON.stringify(res.value.json)}\n`);
    else deps.out(res.value.verbatim === true ? res.value.text : `${res.value.text}\n`);
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}
