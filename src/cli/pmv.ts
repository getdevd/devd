import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { storedRecords } from "../core/card-criteria.ts";
import {
  type Config,
  describeConfigError,
  devdHome,
  isInstalledEnvironment,
  loadConfig,
  trackerProjectSet,
} from "../core/config.ts";
import { causeRefusal } from "../core/gap.ts";
import { CardId, cardRefSafe, trackerId } from "../core/ids.ts";
import { NONE, type Refusal, typedRefusal } from "../core/refusal.ts";
import { err, ok, type Result } from "../core/result.ts";
import { mayActAs } from "../core/role-rank.ts";
import { describeStoreError, type SessionUsage, Store } from "../core/store.ts";
import { scrubSecrets, secretsOfSession, storedOutput } from "../core/verifier-secrets.ts";
import { failedCriteria } from "../flow/acceptance.ts";
import { callerOf } from "../messages/address.ts";
import { readSurfaces, repoEnvironment } from "../pmv/landed-env.ts";
import { criterionHash } from "../pmv/pmv.ts";
import {
  checkRehearsalReport,
  isRehearsalSession,
  recordResult,
  requestOfSession,
  resultOf,
} from "../pmv/rehearsal.ts";
import { checkReport, storedVerifierCriteria, type VerifierReport } from "../pmv/report.ts";
import { fetchGet } from "../pmv/web-version.ts";
import type { LandedLedger } from "../ship/ledger.ts";
import { openRefusalBlocker } from "../tick/blocker.ts";
import {
  type CardError,
  describeCardError,
  type OpenConnection,
  openTlConnection,
  writeRefusal,
} from "../trackers/cards.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { describeHqError, HQ_STORE_MS, hqCallOf } from "./hq-call.ts";
import { ledgerOf, storeHooksOf } from "./ledger-of.ts";
import { callerEnv, handoffRefusal, sessionProject } from "./session-project.ts";
import { hqChangedPaths, hqDescends, hqGit } from "./tick.ts";

const PMV_USAGE = `usage: devd pmv report --card <id> --file <verdict.json>
       devd pmv waive --card <id> --criterion <n> --reason <text> [--project <name>]
       devd pmv unwaive --card <id> --criterion <n> --reason <text>
       devd pmv reopen --card <id> --reason <text>
       devd pmv surfaces --commit <sha>

  report   the verifier of a landed card stores its verdict: a JSON file with one entry
           {"n", "verdict": "PASS"|"FAIL"|"CANNOT_JUDGE", "evidence"[, "command", "output"][, "cause": {"kind", "resource"}]} for each criterion that is the verifier's
           (post-merge, post-deploy and e2e). A file with a missing or extra entry is refused.
           A PASS entry needs "command" (what you ran) and "output" (what it printed), both non-empty.
           A CANNOT_JUDGE entry needs a cause: a kind and a name listed by \`devd gap resource add\`.
           Exit 0 for PASS or CANNOT_JUDGE, 1 for FAIL, 2 for a refusal.
  waive    a TL, an EM or the owner accepts a failed criterion of the landed commit, with a
           reason of their own words. An Engineer session is refused.
  unwaive  a TL, an EM or the owner takes back a waiver of the landed commit. An Engineer session
           is refused, and so is a criterion with no waiver. To recover a card, run reopen, then unwaive.
  surfaces read-only: in a repo, prints each deploy surface that the landed commit needs, its
           version URL and whether it shows the commit, then \`start: yes\` or \`start: no (<name>)\`.
  reopen   a TL, an EM or the owner clears the failed-round count of a card whose rounds
           ended in a hand-off, so the verifier may run again.
           A card whose landed commit has a PASS and no waiver is refused, and nothing is written.
`;

const ZERO_USAGE: SessionUsage = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

const ReportFlags = z.strictObject({ card: CardId, file: z.string().min(1) });
const WaiveFlags = z.strictObject({
  card: CardId,
  criterion: z.string().regex(/^[1-9]\d*$/, "--criterion is a criterion number"),
  reason: z.string().trim().min(1),
  project: z.string().min(1).optional(),
});
const UnwaiveFlags = z.strictObject({
  card: CardId,
  criterion: z.string().regex(/^[1-9]\d*$/, "--criterion is a criterion number"),
  reason: z.string().trim().min(1),
});
const ReopenFlags = z.strictObject({ card: CardId, reason: z.string().trim().min(1) });

/** The caller's name for an act of a TL, or why it may not act. A call outside a session is the owner. */
function leader(store: Store, env: CliDeps["env"]): Result<string, string> {
  const refused = handoffRefusal(store, env);
  if (refused !== null) return err(refused);
  const id = callerEnv(env).DEVD_SESSION_ID;
  if (id === undefined || id === "") return ok("owner");
  const row = store.getSession(id);
  if (row === null) return err(`DEVD_SESSION_ID ${id} is not a known session`);
  return mayActAs(row.role, "tl")
    ? ok(id)
    : err(`only a TL or EM session or the owner may do this; ${id} is ${row.role}`);
}

/** Opens the config and the store of `devd pmv <verb>`. */
function opened(verb: string, deps: CliDeps) {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return null;
  }
  const store = Store.openIn(home, config.value, deps.clock, storeHooksOf(deps));
  if (!store.ok) {
    deps.err(`devd pmv ${verb}: ${describeStoreError(store.error)}\n`);
    return null;
  }
  return { home, config: config.value, store: store.value };
}

/** What a report is checked against: the card's newest landing and the criteria that are the verifier's. */
type Landed = { readonly commit: string; readonly seq: number; readonly wanted: number[] };

/** The landing of `card` and the verifier's criteria, or why the card cannot be reported on. */
async function landedOf(
  ledger: LandedLedger,
  store: Store,
  card: CardId,
): Promise<Result<Landed, string>> {
  const state = await ledger.landingState(card);
  if (!state.ok) return err(state.error);
  const newest = await ledger.newestLanding(card);
  if (!newest.ok) return err(newest.error);
  if (state.value.commit === null || newest.value === null)
    return err(`card ${card} has not landed`);
  const read = storedVerifierCriteria(store, card);
  if (!read.ok) return err(`card ${card}: ${read.error}`);
  const wanted = read.value;
  if (wanted.length === 0)
    return err(`card ${card} has no post-merge, post-deploy or e2e criterion`);
  return ok({ commit: state.value.commit, seq: newest.value.seq, wanted });
}

/** The JSON of the report file, or why it cannot be read. */
function readReport(deps: CliDeps, file: string): Result<unknown, string> {
  const path = isAbsolute(file) ? file : resolve(deps.cwd, file);
  try {
    return ok(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    return err(`cannot read ${path} as JSON: ${e instanceof Error ? e.message : e}`);
  }
}

/** Stores the verdict; null when it is stored, else the exit code after the refusal is printed. */
async function storeVerdict(
  deps: CliDeps,
  ledger: LandedLedger,
  card: CardId,
  landed: Landed,
  report: VerifierReport,
  session: string,
  project: string,
): Promise<number | null> {
  // The cause keeps its project, so a pruned verifier session cannot move the blocker.
  const secrets = secretsOfSession(deps.env);
  const criteria = report.criteria.map((c) => {
    const { command, output, ...rest } = c;
    return {
      ...rest,
      ...(command === undefined ? {} : { command: scrubSecrets(command, secrets) }),
      ...(output === undefined ? {} : { output: storedOutput(output, secrets) }),
      ...(c.cause === undefined ? {} : { cause: { ...c.cause, project } }),
    };
  });
  const stored = await ledger.recordPmvVerdict(
    {
      card_id: card,
      commit_sha: landed.commit,
      verdict: report.verdict,
      criteria: JSON.stringify(criteria),
    },
    ZERO_USAGE,
    landed.seq,
    session,
  );
  if (stored.ok && !("superseded" in stored.value)) return null;
  const why = stored.ok ? `card ${card} landed again; nothing stored` : stored.error;
  deps.err(`devd pmv report: could not store the verdict: ${why}\n`);
  // Exit 1 is a FAIL verdict, so a report that was not stored exits 2.
  return EXIT_USAGE;
}

/** True when the store records the session as a member of the release session for exactly this card. */
const releaseMember = (store: Store, session: string, card: CardId): boolean =>
  typeof store.eventWhere("verify.started", { card, session }, "newest")?.data.release === "string";

/** Authenticate the verifier for this card before reading its landing or criteria. */
function sessionRefusal(deps: CliDeps, store: Store, card: CardId): string | null {
  const caller = callerOf(deps.env, store);
  if (!caller.ok) return caller.error;
  if (caller.value.kind !== "session") return "the caller is not a session";
  const row = store.getSession(caller.value.from);
  // The report that the store takes also names a release session that was started for the card.
  return row?.verifier && (row.card_id === card || releaseMember(store, row.session_id, card))
    ? null
    : `session ${caller.value.from} is not the verifier of ${card}`;
}

const TEXT_FIELDS = ["evidence", "command", "output", "cause"];

/** The report with the session's secrets removed from the text of each entry; another shape is left as it is. */
function scrubbedReport(raw: unknown, secrets: Readonly<Record<string, string>>): unknown {
  if (typeof raw !== "object" || raw === null || !("criteria" in raw)) return raw;
  const { criteria } = raw;
  if (!Array.isArray(criteria)) return raw;
  const entries: unknown[] = criteria;
  return {
    ...raw,
    criteria: entries.map((entry) =>
      typeof entry !== "object" || entry === null
        ? entry
        : Object.fromEntries(
            Object.entries(entry).map(([k, v]) => [
              k,
              TEXT_FIELDS.includes(k) && typeof v === "string" ? scrubSecrets(v, secrets) : v,
            ]),
          ),
    ),
  };
}

/** `devd pmv report`: stores the verifier's verdict for the card's newest landing. */
async function reportCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    { card: { type: "string" }, file: { type: "string" } },
    ReportFlags,
  );
  if (!flags.ok) {
    deps.err(`devd pmv report: ${flags.error}\n${PMV_USAGE}`);
    return EXIT_USAGE;
  }
  const { card } = flags.value;
  const raw = readReport(deps, flags.value.file);
  if (!raw.ok) {
    deps.err(`devd pmv report: ${raw.error}\n`);
    return EXIT_USAGE;
  }
  const hq = hqCallOf(deps);
  if (hq === null) return recordReport(card, raw.value, deps);
  // Only the JSON crosses the worker boundary, with this session's secrets already removed: HQ
  // does not hold them. HQ never opens a worker-supplied path.
  const reply = await hq(["pmv", "report-stdin", "--card", card], {
    stdin: JSON.stringify(scrubbedReport(raw.value, secretsOfSession(deps.env))),
    timeoutMs: HQ_STORE_MS,
  });
  if (!reply.ok) {
    deps.err(`devd pmv report: cannot reach HQ: ${describeHqError(reply.error)}\n`);
    return EXIT_USAGE;
  }
  deps.out(reply.value.stdout);
  deps.err(reply.value.stderr);
  if (reply.value.exitCode === EXIT_OK) return EXIT_OK;
  return reply.value.exitCode === EXIT_FAIL && reply.value.stdout.trimEnd().endsWith("\nFAIL")
    ? EXIT_FAIL
    : EXIT_USAGE;
}

async function reportStdin(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(args, { card: { type: "string" } }, z.strictObject({ card: CardId }));
  if (!flags.ok) return EXIT_USAGE;
  let raw: unknown;
  try {
    raw = JSON.parse(await deps.readStdin());
  } catch {
    deps.err("devd pmv report: invalid JSON on stdin\n");
    return EXIT_USAGE;
  }
  return recordReport(flags.value.card, raw, deps);
}

const verifierProject = (store: Store, session: string): string =>
  store.getSession(session)?.project ?? "";

/** Why a criterion's cause is refused: not valid or not listed for the verifier's project. */
function causeProblem(store: Store, session: string, report: VerifierReport): string | null {
  const project = verifierProject(store, session);
  for (const c of report.criteria) {
    const refusal = c.cause === undefined ? null : causeRefusal(store, project, c.cause);
    if (refusal !== null) return `criterion ${c.n}: ${refusal}`;
  }
  return null;
}

/** The refusal of a verifier report for a card that has not landed or has nothing to verify. */
export function reportNotReadyRefusal(card: CardId, why: string): Refusal {
  return typedRefusal(
    "report-not-ready",
    "pmv.report-not-ready",
    NONE,
    why,
    `a card that has landed and holds a post-merge, post-deploy or e2e criterion (${card})`,
    "none: report again after the card lands, or edit the card's criteria",
  );
}

/** The refusal of a verifier report that does not match the card's verifier criteria. */
export function reportInvalidRefusal(why: string): Refusal {
  return typedRefusal(
    "report-invalid",
    "pmv.report-invalid",
    NONE,
    why,
    "a report that holds each verifier criterion of the card once",
    "none: the verifier corrects the report file and reports again",
  );
}

/** The refusal of a verifier report whose cause of a criterion no gap lists. */
export function causeInvalidRefusal(why: string): Refusal {
  return typedRefusal(
    "cause-invalid",
    "pmv.cause-invalid",
    NONE,
    why,
    "a cause that is valid and listed for the verifier's project",
    "none: the verifier names a listed cause and reports again",
  );
}

/** Prints a refused report that stores nothing and, unless `blocker` is false, opens the blocker of its card. */
function refuseReport(
  store: Store,
  deps: CliDeps,
  card: CardId,
  refused: Refusal,
  blocker = true,
): void {
  deps.err(`devd pmv report: refused, nothing stored: ${refused.detail}\n`);
  // A refusal that the verifier fixes itself opens no blocker: its text lists what to change.
  if (blocker) openRefusalBlocker(store, store.newestEngineerSession(card)?.project, card, refused);
}

/** Prints why a rehearsal report was not stored; exit code of a usage error. */
function rehearsalNotStored(deps: CliDeps, why: string): number {
  deps.err(`devd pmv report: refused, nothing stored: ${why}\n`);
  return EXIT_USAGE;
}

/** The report of a rehearsal session: it stores the result of the open request and no verdict. */
function recordRehearsalReport(
  card: CardId,
  raw: unknown,
  deps: CliDeps,
  store: Store,
  session: string,
): number {
  const request = requestOfSession(store, session);
  if (request === null || request.card !== card)
    return rehearsalNotStored(deps, "this rehearsal has no open request for the card");
  if (resultOf(store, card, request.id) !== null)
    return rehearsalNotStored(deps, "this rehearsal request already has its result");
  const entries = checkRehearsalReport(
    raw,
    request.checks.map((c) => c.n),
  );
  if (!entries.ok) return rehearsalNotStored(deps, entries.error);
  recordResult(store, request, "report", session, entries.value);
  for (const e of entries.value) deps.out(`${e.n}. ${e.verdict}\n`);
  deps.out("rehearsal stored; end your turn\n");
  return EXIT_OK;
}

/** Tells the verifier which entries of its report were dropped because they are not its own. */
function noteIgnored(deps: CliDeps, report: VerifierReport): void {
  if (report.ignored.length > 0)
    deps.err(
      `devd pmv report: ignored entries not owned by the verifier: ${report.ignored.join(", ")}\n`,
    );
}

async function recordReport(card: CardId, raw: unknown, deps: CliDeps): Promise<number> {
  const session = callerEnv(deps.env).DEVD_SESSION_ID;
  if (session === undefined || session === "") {
    deps.err("devd pmv report: refused: only the verifier session of the card may report\n");
    return EXIT_USAGE;
  }
  const open = opened("report", deps);
  if (open === null) return EXIT_USAGE;
  const { store } = open;
  try {
    const unauthenticated = sessionRefusal(deps, store, card);
    if (unauthenticated !== null) {
      deps.err(`devd pmv report: refused: ${unauthenticated}\n`);
      return EXIT_USAGE;
    }
    // A rehearsal session reports CAN_RUN or SETUP for each live check, and no pmv verdict.
    if (isRehearsalSession(store, session))
      return recordRehearsalReport(card, raw, deps, store, session);
    const ledger = ledgerOf(deps, store);
    const landed = await landedOf(ledger, store, card);
    if (!landed.ok) {
      const refused = reportNotReadyRefusal(card, landed.error);
      deps.err(`devd pmv report: refused: ${refused.detail}\n`);
      openRefusalBlocker(store, store.newestEngineerSession(card)?.project, card, refused);
      return EXIT_USAGE;
    }
    const report = checkReport(raw, landed.value.wanted);
    if (!report.ok) {
      refuseReport(store, deps, card, reportInvalidRefusal(report.error));
      return EXIT_USAGE;
    }
    noteIgnored(deps, report.value);
    const refusal = causeProblem(store, session, report.value);
    if (refusal !== null) {
      refuseReport(store, deps, card, causeInvalidRefusal(refusal), false);
      return EXIT_USAGE;
    }
    const failed = await storeVerdict(
      deps,
      ledger,
      card,
      landed.value,
      report.value,
      session,
      verifierProject(store, session),
    );
    if (failed !== null) return failed;
    for (const c of report.value.criteria) deps.out(`${c.n}. ${c.verdict}\n`);
    deps.out(`${report.value.verdict}\n`);
    return report.value.verdict === "FAIL" ? EXIT_FAIL : EXIT_OK;
  } catch (e) {
    deps.err(`devd pmv report: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_USAGE;
  } finally {
    store.close();
  }
}

/** The hash of criterion `n` in the card's stored text, as the event field; empty when there is none. */
function hashOf(store: Store, card: string, n: number): { criterion_hash?: string } {
  const records = storedRecords(store.criteriaOf(card));
  const hash = records.ok ? criterionHash(records.value, n) : null;
  return hash === null ? {} : { criterion_hash: hash };
}

/** The refusal text when the card is outside the project's tracker projects, else null. */
async function outsideText(
  store: Store,
  open: OpenConnection,
  card: string,
): Promise<string | null> {
  const outside = await writeRefusal(store, open, card);
  return outside === null ? null : describeCardError(outside);
}

/**
 * The refusal text of a waiver on a card that is outside the project's tracker projects, or
 * whose tracker project cannot be checked; null when the project has no set or the card is inside.
 */
async function waiveOutside(
  store: Store,
  config: Config,
  project: string | undefined,
  tracker: Result<OpenConnection, CardError>,
  card: string,
): Promise<string | null> {
  if (trackerProjectSet(config.projects?.[project ?? ""]) === undefined) return null;
  const id = cardRefSafe(card);
  if (!id.success) return `${card} is not a card id, so its tracker project cannot be checked`;
  if (!tracker.ok)
    return `the tracker project of ${card} cannot be checked: ${describeCardError(tracker.error)}`;
  return outsideText(store, tracker.value, id.data);
}

/** The landed commit whose failed criterion can be waived, or the refusal text. */
function waivableCommit(
  store: Store,
  card: string,
  criterion: number,
): string | { readonly refusal: string } {
  const commit = store.landingCommit(CardId.parse(card));
  const verdict = commit === null ? null : store.getPmvVerdict(card, commit);
  if (commit === null)
    return {
      refusal:
        `card ${card} has not landed, so no verdict exists and a waiver has no failed result to accept. ` +
        `To drop criterion ${criterion} now, run devd card edit ${card} --body-file <path> --project <name> ` +
        `with the criterion removed, and record the owner's reason in a Decided line`,
    };
  if (verdict === null)
    return {
      refusal:
        `card ${card} landed as ${commit.slice(0, 12)} and no verdict exists yet for it, ` +
        `so there is no failed criterion to waive. Wait for the verdict, or run the verification`,
    };
  if (!(failedCriteria(verdict.criteria) ?? []).includes(criterion))
    return { refusal: `criterion ${criterion} of ${card} did not fail at ${commit.slice(0, 12)}` };
  return commit;
}

/** `devd pmv waive`: a TL accepts one failed criterion of the landed commit, with a reason. */
async function waiveCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    {
      card: { type: "string" },
      criterion: { type: "string" },
      reason: { type: "string" },
      project: { type: "string" },
    },
    WaiveFlags,
  );
  if (!flags.ok) {
    deps.err(`devd pmv waive: ${flags.error}\n${PMV_USAGE}`);
    return EXIT_USAGE;
  }
  const { card, project } = flags.value;
  const criterion = Number(flags.value.criterion);
  const reason = flags.value.reason;
  const open = opened("waive", deps);
  if (open === null) return EXIT_USAGE;
  const { store, config, home } = open;
  const refuse = (why: string) => {
    deps.err(`devd pmv waive: refused, nothing was written: ${why}\n`);
    return EXIT_USAGE;
  };
  try {
    const by = leader(store, deps.env);
    if (!by.ok) return refuse(by.error);
    if (hqCallOf(deps) !== null) return refuse("run it on HQ, where the card's record is");
    const selected = sessionProject(config, home, deps, project);
    const id = cardRefSafe(card);
    const tracker = openTlConnection(config, selected.project, deps.env, home, deps.tracker);
    // A card outside the project's tracker projects gets no waiver and no comment.
    const outside = await waiveOutside(store, config, selected.project, tracker, card);
    if (outside !== null) return refuse(outside);
    const found = waivableCommit(store, card, criterion);
    if (typeof found !== "string") return refuse(found.refusal);
    const commit = found;
    const refused = store.waiveAfterNotice({
      card,
      commit,
      criterion,
      reason,
      by: by.value,
      ...hashOf(store, card, criterion),
    });
    if (refused !== null) return refuse(refused);
    const note = `pmv waived: criterion ${criterion} of ${card} at ${commit.slice(0, 12)}: ${reason}`;
    deps.out(`${note}\n`);
    if (id.success && tracker.ok) {
      const posted = await tracker.value.tracker.comment(trackerId(id.data), note);
      if (!posted.ok) deps.err(`devd pmv waive: the waiver is recorded; the card comment failed\n`);
    }
    return EXIT_OK;
  } finally {
    store.close();
  }
}

/** `devd pmv unwaive`: a TL takes back a waiver of one criterion of the landed commit. */
async function unwaiveCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    { card: { type: "string" }, criterion: { type: "string" }, reason: { type: "string" } },
    UnwaiveFlags,
  );
  if (!flags.ok) {
    deps.err(`devd pmv unwaive: ${flags.error}\n${PMV_USAGE}`);
    return EXIT_USAGE;
  }
  const { card, reason } = flags.value;
  const criterion = Number(flags.value.criterion);
  const open = opened("unwaive", deps);
  if (open === null) return EXIT_USAGE;
  const { store } = open;
  const refuse = (why: string) => {
    deps.err(`devd pmv unwaive: refused, nothing was written: ${why}\n`);
    return EXIT_USAGE;
  };
  try {
    const by = leader(store, deps.env);
    if (!by.ok) return refuse(by.error);
    if (hqCallOf(deps) !== null) return refuse("run it on HQ, where the card's record is");
    const refused = store.unwaive({ card, criterion, reason, by: by.value });
    if (refused !== null) return refuse(refused);
    deps.out(`pmv unwaived: criterion ${criterion} of ${card}: ${reason}\n`);
    return EXIT_OK;
  } finally {
    store.close();
  }
}

/** `devd pmv reopen`: clears the failed-round count, so the verifier may run again. */
async function reopenCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    { card: { type: "string" }, reason: { type: "string" } },
    ReopenFlags,
  );
  if (!flags.ok) {
    deps.err(`devd pmv reopen: ${flags.error}\n${PMV_USAGE}`);
    return EXIT_USAGE;
  }
  const open = opened("reopen", deps);
  if (open === null) return EXIT_USAGE;
  const { store } = open;
  try {
    const by = leader(store, deps.env);
    if (!by.ok) {
      deps.err(`devd pmv reopen: refused, nothing was written: ${by.error}\n`);
      return EXIT_USAGE;
    }
    const { refused, written } = store.reopenVerificationNoted(
      flags.value.card,
      flags.value.reason,
      by.value,
    );
    if (refused !== null) {
      deps.err(`devd pmv reopen: refused, nothing was written: ${refused}\n`);
      return EXIT_USAGE;
    }
    deps.out(
      written
        ? `verifier rounds of ${flags.value.card} cleared\n`
        : `${flags.value.card} is already reopened; nothing was written\n`,
    );
    deps.out(
      "devd starts the next verifier by itself in a later pass; no message or manual start is needed\n",
    );
    return EXIT_OK;
  } finally {
    store.close();
  }
}

/** `devd pmv surfaces`: what the gate before a verifier start reads for a commit; writes nothing. */
async function surfacesCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    { commit: { type: "string" } },
    z.strictObject({ commit: z.string().regex(/^[0-9a-f]{7,64}$/i, "--commit is a commit id") }),
  );
  if (!flags.ok) {
    deps.err(`devd pmv surfaces: ${flags.error}\n${PMV_USAGE}`);
    return EXIT_USAGE;
  }
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const env = repoEnvironment(deps.cwd);
  if (!env.ok) {
    deps.err(`devd pmv surfaces: ${env.error}\n`);
    return EXIT_USAGE;
  }
  if (env.value === undefined || isInstalledEnvironment(env.value)) {
    deps.err("devd pmv surfaces: the repo config has no web pmv_environment\n");
    return EXIT_USAGE;
  }
  const git = hqGit(deps, config.value);
  const commit = flags.value.commit;
  let changed: readonly string[] | undefined;
  if (env.value.surfaces !== undefined) {
    try {
      changed = await hqChangedPaths(git)(deps.cwd, commit);
    } catch (e) {
      deps.out(
        `start: no (the landed files cannot be read: ${e instanceof Error ? e.message : e})\n`,
      );
      return EXIT_OK;
    }
  }
  const reads = await readSurfaces(
    env.value,
    { repo: deps.cwd, commit },
    { inTag: async () => null, get: fetchGet, descends: hqDescends(git) },
    changed,
  );
  for (const r of reads) deps.out(`${r.name} ${r.url ?? "-"} ${r.shown}\n`);
  const failing = reads.find((r) => r.shown !== "yes");
  deps.out(failing === undefined ? "start: yes\n" : `start: no (${failing.name})\n`);
  return EXIT_OK;
}

/** `devd pmv report|waive|reopen|surfaces`. */
export async function pmvCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const rest = args.slice(1);
  switch (args[0]) {
    case "--help":
    case "-h":
      deps.out(PMV_USAGE);
      return EXIT_OK;
    case "report":
      return reportCommand(rest, deps);
    case "report-stdin":
      return reportStdin(rest, deps);
    case "waive":
      return waiveCommand(rest, deps);
    case "unwaive":
      return unwaiveCommand(rest, deps);
    case "reopen":
      return reopenCommand(rest, deps);
    case "surfaces":
      return surfacesCommand(rest, deps);
    default:
      deps.err(PMV_USAGE);
      return EXIT_USAGE;
  }
}
