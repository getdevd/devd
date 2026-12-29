import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  type Config,
  describeConfigError,
  devdHome,
  engineerWritablePaths,
  HQ_MACHINE,
  loadConfig,
  loadRepoConfig,
  standaloneInstall,
} from "../core/config.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import type { EventSink } from "../core/events.ts";
import { CardId, cardRef } from "../core/ids.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { repoKeyOf } from "../core/needs.ts";
import { cardEdit, configCommand, type Refusal, typedRefusal } from "../core/refusal.ts";
import { repoCommandEnv } from "../core/repo-command-env.ts";
import { err } from "../core/result.ts";
import type { run } from "../core/run.ts";
import {
  describeStoreError,
  Store,
  VERIFY_FAIL_CAP,
  type VerificationRow,
  type VerifyStage,
} from "../core/store.ts";
import { cardKeyOf } from "../gates/review/card-key.ts";
import { HqLedgerError } from "../gates/review/gate.ts";
import { callerOf, unackedTlTellsOf } from "../messages/address.ts";
import { type CodexVerifyInput, verifyResetCall } from "../remote/worker.ts";
import type { CodexRebasePlan } from "../sessions/codex/handoff.ts";
import { sandboxCodexVerify } from "../sessions/codex/verify-command.ts";
import {
  auditCodexVerifyDependencies,
  prepareCodexVerifySnapshot,
  readCodexVerifyCheck,
  requireSystemdPass,
  scanCodexVerifyOwnerRules,
  stageCodexVerifyBunCache,
} from "../sessions/codex/verify-snapshot.ts";
import { CODEX_ENGINEER_VARIABLE } from "../sessions/runner.ts";
import { srtRun } from "../sessions/srt.ts";
import { syncWithDefault } from "../ship/ship.ts";
import { verifyBaseRed } from "../tick/base-red.ts";
import { openRefusalBlocker } from "../tick/blocker.ts";
import { commentCard, openTlConnection } from "../trackers/cards.ts";
import type { GitRunner } from "../vcs/git.ts";
import { readJunit } from "../verify/junit.ts";
import { describeLoad } from "../verify/load.ts";
import { processAlive } from "../verify/marker.ts";
import { gateKey } from "../verify/timed-gate.ts";
import {
  CAUSE_EVENT,
  causePath,
  describeVerifyError,
  errorCodeOf,
  FULL_FAILED_EVENT,
  hasFullPass,
  isInputError,
  readCheck,
  type VerifyDeps,
  type VerifyError,
  type VerifyOutcome,
  type VerifyResult,
  verifyCard,
} from "../verify/verify.ts";
import { parseFlags } from "./args.ts";
import { publishBeforeCodexGate } from "./codex-engineer-gate.ts";
import {
  type CliDeps,
  EXIT_FAIL,
  EXIT_HOST_LOADED,
  EXIT_OK,
  EXIT_USAGE,
  noticeOf,
} from "./deps.ts";
import { followupCommand } from "./followup.ts";
import { EXIT_HQ_AHEAD_BEFORE_RUN } from "./hq-ahead.ts";
import { hqCallFor, hqCallOf, hqStore } from "./hq-call.ts";
import { hqEventSink } from "./hq-events.ts";
import { HQ_OPS } from "./hq-ops.ts";
import { eventsOf, incidentsOf, reviewLedgerOf, storeHooksOf } from "./ledger-of.ts";
import { askCommand, tellCommand } from "./messages.ts";
import { needsOf } from "./needs-ledger.ts";
import { cardWorktree, repoDeps } from "./repo-folder.ts";
import { callerEnv, projectCallerId, sessionProject } from "./session-project.ts";
import { cliTransport } from "./spawn.ts";
import {
  DETACHED_VARIABLE,
  detachedVerify,
  LOG_VARIABLE,
  loggedVerify,
  shouldDetach,
} from "./verify-detach.ts";
import { waitForGate } from "./verify-gate.ts";
import { verifyQueueCommand } from "./verify-queue.ts";

const USAGE = "usage: devd verify --card <id> --check <file>\n";
const FULL_USAGE = "usage: devd verify --full --card <id>\n";
const HAS_PASS_USAGE = "usage: devd verify --has-pass --card <id> [--commit <sha>]\n";
const RESET_USAGE = "usage: devd verify --reset <id> [--project <name>]\n";
const CAUSE_USAGE = 'usage: devd verify --card <id> --cause "<text>"\n';
const REQUEST_USAGE = 'usage: devd verify --request-reset <id> [--cause "<text>"]\n';

const VerifyFlags = z.strictObject({
  card: CardId.optional(),
  check: z.string().min(1).optional(),
  reset: CardId.optional(),
  project: z.string().min(1).optional(),
  "request-reset": CardId.optional(),
  cause: z.string().optional(),
  base: z.string().min(1).optional(),
  full: z.boolean().optional(),
  "has-pass": z.boolean().optional(),
  commit: z.string().min(1).optional(),
});

/** The characters of a commit or tree id shown in the human line. */
const SHORT = 12;

/** The stage line of a PASS: the stage that ran and what ship still needs. */
function stageLine(
  card: string,
  stage: VerifyStage | undefined,
  missing: readonly string[],
): string {
  const name =
    stage === "full" ? "stage 2 (full tests and e2e)" : "stage 1 (lint, targeted tests, fix check)";
  const rest =
    missing.length === 0
      ? "nothing is missing before ship"
      : `still missing before ship: ${missing.join(", ")}`;
  return `verify ${card}: ${name} passed; ${rest}\n`;
}

function passedLine(r: VerifyResult): string {
  if (r.class === "no_behaviour")
    return `verify ${r.card_id}: passed: no behaviour change (${r.reason ?? ""})\n`;
  if (r.class === "build_only") return `verify ${r.card_id}: passed: build only, no tests\n`;
  const n = Object.keys(r.base_outcomes ?? {}).length;
  return (
    `verify ${r.card_id}: passed: fix check, ${n} test(s) fail on base ` +
    `${r.base_commit.slice(0, SHORT)} and pass on tree ${r.tree_id.slice(0, SHORT)}\n`
  );
}

/** The gate wait and run seconds, the load and the cap of the run. */
function loadLine(r: VerifyResult): string {
  const seconds = (ms: number | null) => (ms === null ? "?" : Math.round(ms / 1000));
  const jobs = r.test_jobs === null || r.test_jobs === "unset" ? null : Number(r.test_jobs);
  return (
    `verify ${r.card_id}: gate wait ${seconds(r.gate_wait_ms)} s, run ${seconds(r.run_ms)} s; ` +
    `${describeLoad(r.load, jobs)}\n`
  );
}

function failedText(card: string, error: VerifyError): string {
  if (error.kind === "cause-needed")
    return error.step === undefined
      ? `devd verify: ${card}: the full tests already failed on tree ${error.tree.slice(0, SHORT)}; find the cause, then record it with devd verify --card ${card} --cause "<cause>"\n`
      : `devd verify: ${card}: ${error.step} already failed a verify; find the cause, then record it with devd verify --card ${card} --cause "<cause>"${causePath(error.outputPath)}\n`;
  const output = "output" in error && error.output !== "" ? `${error.output}\n` : "";
  const classification =
    error.kind === "no-proof" ? ` (${error.subtype ?? "unknown"}, ${error.side})` : "";
  return `devd verify: ${card}: ${errorCodeOf(error)}${classification}: ${describeVerifyError(error)}\n${output}`;
}

/** Only variables that are set, and no session `TMPDIR`: a child process gets exactly these. */
export function verifyCommandEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return repoCommandEnv(env);
}

/**
 * The verify errors that count toward the cap: the run reached the test gate. A run that
 * ends at the lint or format step is cheap and counts as zero. The rest leave the count as it was.
 */
export const VERIFY_COUNTS = {
  "check-unreadable": false,
  "check-invalid": false,
  "verify-input": false,
  "no-check": false,
  "not-a-repo": false,
  "repo-config": false,
  "git-failed": false,
  "dirty-tree": false,
  "rebase-refused": false,
  "rebase-conflict": false,
  "lint-failed": false,
  "push-hook-failed": false,
  "tests-failed": true,
  "targeted-invalid": false,
  "targeted-failed": false,
  "e2e-failed": false,
  "no-static-pass": false,
  "no-review-pass": false,
  "cause-needed": false,
  "hq-failed": false,
  "host-loaded": false,
  load: false,
  "invalid-setting": false,
  interrupted: false,
  "no-proof": true,
  "main-red": false,
  "head-is-base": false,
  "passes-on-base": true,
  "fails-on-head": true,
  "tree-changed": true,
  "gate-busy": false,
} satisfies Readonly<Record<VerifyError["kind"], boolean>>;

const NOT_BLOCKED = (card: string) => `verify ${card}: not blocked; nothing to reset\n`;
/** The event that records the one ask for a pinned test outside the card's files. */
const PINNED_EVENT = "verify.pinned-outside-scope";
/** The event that releases a claim whose ask could not be sent. */
const PINNED_FAILED = "verify.pinned-outside-scope-failed";
/** The event that marks an ask sent while its follow-up was not saved: a later verify saves it. */
const PINNED_UNSAVED = "verify.pinned-outside-scope-unsaved";
const PINNED_KINDS = [PINNED_EVENT, PINNED_FAILED, PINNED_UNSAVED];

/** The files in backticks in the `## Files` section of a card text, or null when it has none. */
export function filesListed(description: string): string[] | null {
  let inside = false;
  let fenced = false;
  let found = false;
  const files: string[] = [];
  for (const line of description.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (/^#{1,2} /.test(line)) {
      inside = /^## Files *$/.test(line.trimEnd()) && !found;
      found ||= inside;
      continue;
    }
    if (inside) for (const m of line.matchAll(/`([^`\s]+)`/g)) files.push(m[1] ?? "");
  }
  return found ? files : null;
}

/** True when `file` is named in the list, or lies under a directory the list names. */
function listed(file: string, files: readonly string[]): boolean {
  return files.some((f) => f === file || (f.endsWith("/") && file.startsWith(f)));
}

const MANIFEST = "test/integration/manifest.json";
const BUDGETS = "test/integration/budgets-4core.json";
/** The test that holds the budget rows against the manifest. */
const ROW_TEST = "test/integration/scripts/budgets-4core.test.ts";
const INTEGRATION_FILE = /^test\/integration\/.+\.test\.ts$/;

/** What a card with a new integration test file may touch in the manifest and budget tables. */
export type RowScope = {
  /** The new integration test files the Files list names. */
  readonly files: readonly string[];
  /** The rows of those files, as `<table>:<key>`. */
  readonly allowed: readonly string[];
  /** Rows of other files that the branch changed, as `<table>:<key>`. */
  readonly refused: readonly string[];
};

const ManifestTable = z.array(z.object({ file: z.string() }).passthrough());
const BudgetTable = z.record(z.string(), z.unknown());

/** The rows of a table by key: the manifest is a list keyed by `file`, the budgets an object. */
function rowsOf(text: string | null): Map<string, string> {
  const rows = new Map<string, string>();
  if (text === null) return rows;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return rows; // An unreadable table has no rows to compare.
  }
  const list = ManifestTable.safeParse(json);
  // A key held by several rows compares as all of them, so no duplicate hides an edit.
  if (list.success)
    for (const r of list.data) rows.set(r.file, `${rows.get(r.file) ?? ""}${JSON.stringify(r)}`);
  const table = BudgetTable.safeParse(json);
  if (table.success && !Array.isArray(json))
    for (const [k, v] of Object.entries(table.data)) rows.set(k, JSON.stringify(v));
  return rows;
}

async function gitText(git: GitRunner, cwd: string, args: string[]): Promise<string | null> {
  const res = await git({ cwd, args, timeoutMs: 10_000 });
  return res.ok && res.value.exitCode === 0 ? res.value.stdout : null;
}

function fileText(cwd: string, path: string): string | null {
  try {
    return readFileSync(join(cwd, path), "utf8");
  } catch {
    return null;
  }
}

/** The ref of the default branch that holds the base tables, or null when none resolves. */
async function baseRef(git: GitRunner, cwd: string, base?: string): Promise<string | null> {
  if (base !== undefined) return base;
  for (const ref of ["origin/main", "main"])
    if ((await gitText(git, cwd, ["rev-parse", "--verify", "--quiet", ref])) !== null) return ref;
  return null;
}

/** The rows, as `<table>:<key>`, that differ from the base and are not a key in `keys`. */
async function changedOutside(
  git: GitRunner,
  cwd: string,
  base: string,
  keys: ReadonlySet<string>,
): Promise<string[]> {
  const refused: string[] = [];
  const tables: [string, string][] = [
    ["manifest.json", MANIFEST],
    ["budgets-4core.json", BUDGETS],
  ];
  for (const [table, path] of tables) {
    const before = rowsOf(await gitText(git, cwd, ["show", `${base}:${path}`]));
    const after = rowsOf(fileText(cwd, path));
    for (const k of new Set([...before.keys(), ...after.keys()]))
      if (before.get(k) !== after.get(k) && !keys.has(k)) refused.push(`${table}:${k}`);
  }
  return refused;
}

/**
 * The rows a card with a new integration test file may edit, or null when its Files list names
 * no such file. A file is new when the default branch does not hold it. Rows are compared by
 * key, so a change to the row of any other file is listed as refused.
 */
export async function rowScope(
  listedFiles: readonly string[] | null,
  git: GitRunner,
  cwd: string,
  baseCommit?: string,
): Promise<RowScope | null> {
  const named = (listedFiles ?? []).filter((f) => INTEGRATION_FILE.test(f));
  if (named.length === 0 || listedFiles?.some((f) => f === MANIFEST || f === BUDGETS)) return null;
  const base = await baseRef(git, cwd, baseCommit);
  if (base === null) return null;
  const files: string[] = [];
  for (const f of named)
    if ((await gitText(git, cwd, ["cat-file", "-e", `${base}:${f}`])) === null) files.push(f);
  if (files.length === 0) return null;
  const keys = new Set(files.map((f) => f.slice("test/integration/".length)));
  const allowed = [...keys].flatMap((k) => [`manifest.json:${k}`, `budgets-4core.json:${k}`]);
  return {
    files,
    allowed,
    refused: await changedOutside(git, cwd, base, keys),
  };
}

/** The line that names the new files and the rows the scope allowed. */
export function rowScopeLine(card: string, scope: RowScope): string {
  return `verify ${card}: scope: new integration test file(s) ${scope.files.join(", ")}; rows allowed: ${scope.allowed.join(", ")}\n`;
}

/** The test files the gate's failure list names, or null when a line names no file. */
function gateFailedFiles(output: string): { files: string[]; unit: boolean } | null {
  const lines = output.split("\n");
  const start = lines.findIndex((l) => l.startsWith("test-run FAILED:"));
  if (start < 0) return null;
  const files: string[] = [];
  let unit = false;
  for (const l of lines.slice(start + 1)) {
    const m = /^ {2}(\S+\.test\.\S+) failed \(exit \d+\)$/.exec(l);
    if (m?.[1] !== undefined) files.push(m[1]);
    else if (/^ {2}the unit tier failed \(exit \d+\)$/.test(l)) unit = true;
    else if (/^ {2}\S/.test(l)) return null;
  }
  return { files, unit };
}

/** The failing tests of the unit tier's report, as ids; null when the report cannot be read. */
async function unitFailures(git: GitRunner, cwd: string): Promise<string[] | null> {
  try {
    const res = await git({
      cwd,
      args: ["rev-parse", "--path-format=absolute", "--git-path", "devd-test-run"],
      timeoutMs: 10_000,
    });
    if (!res.ok || res.value.exitCode !== 0) return null;
    const report = readJunit(readFileSync(join(res.value.stdout.trim(), "unit.junit.xml"), "utf8"));
    if (!report.ok || report.value.problems.length > 0) return null;
    return [...report.value.tests]
      .filter(([, o]) => o.some((x) => x !== "passed" && x !== "skipped"))
      .map(([id]) => id);
  } catch {
    return null;
  }
}

/** The files and test ids of the unit tier's failures; null when they cannot be named. */
async function unitFiles(git: GitRunner, cwd: string): Promise<Pinned | null> {
  const ids = await unitFailures(git, cwd);
  if (ids === null || ids.length === 0) return null;
  const files = ids.map((id) => id.split(" > ")[0] ?? "");
  return files.every((f) => /\.test\.\S+$/.test(f)) ? { files, tests: ids } : null;
}

export type Pinned = {
  readonly files: readonly string[];
  readonly tests: readonly string[];
};

/**
 * The failing test files and tests when every failing test lies outside the card's `## Files`
 * list; null when one is inside it, when the list is missing, or when a failure is not named.
 */
export async function pinnedOutside(
  description: string | undefined,
  output: string,
  git: GitRunner,
  cwd: string,
  baseCommit?: string,
): Promise<Pinned | null> {
  const listedFiles = description === undefined ? null : filesListed(description);
  const gate = gateFailedFiles(output);
  if (listedFiles === null || gate === null) return null;
  const unit = gate.unit ? await unitFiles(git, cwd) : { files: [], tests: [] };
  if (unit === null) return null;
  const files = [...gate.files, ...unit.files];
  // The row test counts as in scope when the failure is about the rows of the new file.
  const rows = files.includes(ROW_TEST) ? await rowScope(listedFiles, git, cwd, baseCommit) : null;
  const rowsOnly =
    rows !== null &&
    rows.refused.length === 0 &&
    rows.files.some((f) => output.includes(f.slice("test/integration/".length)));
  const inScope = (f: string) => listed(f, listedFiles) || (rowsOnly && f === ROW_TEST);
  if (files.length === 0 || files.some(inScope)) return null;
  // A failing integration file prints its failing tests as `(fail)` lines: they name the pin.
  const printed = output
    .split("\n")
    .filter((l) => l.startsWith("(fail) "))
    .map((l) => l.slice("(fail) ".length));
  return {
    files: [...new Set(files)].sort(),
    tests: [...new Set([...unit.tests, ...printed])],
  };
}

const RESET_REFUSED =
  "devd verify: --reset is for the lead, owner, TL and EM; an Engineer asks the TL\n";

/** The role that may reset, as the comment names it; null when the caller may not. */
function resetRole(deps: CliDeps, store: Store): string | null {
  const caller = callerOf(callerEnv(deps.env), store);
  if (!caller.ok) return null;
  if (caller.value.from === "owner") return "lead";
  const role = store.getSession(caller.value.from)?.role;
  return role === "tl" || role === "em" ? role : role === "operator" ? "em" : null;
}

/** Adds the audit comment of a reset to the card. A failure is told, and the reset stands. */
async function commentReset(
  deps: CliDeps,
  config: Config,
  home: string,
  store: Store,
  card: CardId,
  role: string,
  selectedProject?: string,
): Promise<void> {
  const project =
    selectedProject ??
    store.listSessions().findLast((s) => s.card_id === card)?.project ??
    undefined;
  const open = openTlConnection(config, project, deps.env, home, deps.tracker);
  const body = `The verify cap was reset by the ${role} role.`;
  const sent = open.ok ? await commentCard(open.value, cardRef(card), body) : open;
  if (!sent.ok) deps.err(`verify ${card}: reset done; the audit comment failed\n`);
}

/** The machine that holds the card's verify rows: see the newest session record of the card. */
function holdingHost(store: Store, card: CardId, project?: string): string {
  const mine = store
    .listSessions()
    .filter(
      (s) =>
        s.card_id === card &&
        (project === undefined || s.project === null || s.project === project),
    );
  const newest = mine.findLast((s) => s.status !== "gone") ?? mine.at(-1);
  return newest?.machine ?? HQ_MACHINE;
}

function printCleared(deps: CliDeps, card: string, expired: number, kept: number, host: string) {
  const where = host === HQ_MACHINE ? "" : ` on ${host}`;
  deps.out(`verify ${card}: failed-verify count and block cleared${where}\n`);
  if (expired > 0) deps.out(`verify ${card}: ended ${expired} stale running row(s)\n`);
  if (kept > 0) deps.out(`verify ${card}: kept ${kept} running row(s)\n`);
}

/** What a reset did in one store: nothing to clear, cleared, or a failure with its reason. */
type StoreReset =
  | { kind: "nothing" }
  | { kind: "cleared"; expired: number; kept: number }
  | { kind: "failed"; reason: string };

/** Clears the failures of the card in the HQ store. */
function resetHq(store: Store, card: CardId, config: Config): StoreReset {
  try {
    if (!store.verifyResettable(card, config.verify_failure_limit ?? VERIFY_FAIL_CAP))
      return { kind: "nothing" };
    return { kind: "cleared", ...store.resetVerifyBudget(card) };
  } catch (e) {
    return {
      kind: "failed",
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Asks the Engineer host over the worker channel to clear the failures of the card. */
async function resetHost(
  deps: CliDeps,
  config: Config,
  home: string,
  host: string,
  card: CardId,
): Promise<StoreReset> {
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  const res = await verifyResetCall(cliTransport({ logger, home, deps }), host, card);
  if (!res.ok) {
    const reason =
      res.error.kind === "not-run"
        ? `cannot reach it: ${res.error.detail}`
        : "no answer; the reset may have run";
    return { kind: "failed", reason };
  }
  if (res.value.result === "failed") {
    return {
      kind: "failed",
      reason: `it refused the reset: ${res.value.reason}`,
    };
  }
  if (res.value.nothing === true) return { kind: "nothing" };
  return { kind: "cleared", expired: res.value.expired, kept: res.value.kept };
}

/**
 * `--reset`: clears the HQ store and the store of the card's Engineer host. The failures sit in
 * the store of the machine that ran the verify, so both are asked. One that fails does not stop
 * the other; the command then exits non-zero and names the store it could not clear.
 */
function resetSelection(
  store: Store,
  card: CardId,
  deps: CliDeps,
  config: Config,
  home: string,
  explicitProject?: string,
): { host: string; project: string | undefined } | { error: string } {
  const rows = store.listSessions().filter((row) => row.card_id === card);
  const projects = [...new Set(rows.flatMap((row) => (row.project === null ? [] : [row.project])))];
  const resolved = sessionProject(config, home, deps, explicitProject);
  if (resolved.error !== undefined) return { error: resolved.error };
  let project = resolved.project;
  if (projects.length === 1) {
    const only = projects[0];
    if (explicitProject !== undefined && explicitProject !== only)
      return { error: `${card} belongs to ${only}; choose --project ${only}` };
    project = only;
  } else if (projects.length > 1 && (project === undefined || !projects.includes(project))) {
    return {
      error: `${card} has multiple projects; choose --project from: ${projects.join(", ")}`,
    };
  }
  return {
    host: holdingHost(store, card, projects.length === 0 ? undefined : project),
    project,
  };
}

async function resetOf(
  store: Store,
  card: CardId,
  deps: CliDeps,
  config: Config,
  home: string,
  explicitProject?: string,
): Promise<number> {
  const role = resetRole(deps, store);
  if (role === null) {
    deps.err(RESET_REFUSED);
    return EXIT_FAIL;
  }
  const selected = resetSelection(store, card, deps, config, home, explicitProject);
  if ("error" in selected) {
    deps.err(`devd verify: ${selected.error}\n`);
    return EXIT_USAGE;
  }
  const { host, project } = selected;
  const hq = resetHq(store, card, config);
  const remote = host === HQ_MACHINE ? null : await resetHost(deps, config, home, host, card);
  const parts: [string, StoreReset][] = [[HQ_MACHINE, hq]];
  if (remote !== null) parts.push([host, remote]);
  let cleared = false;
  const failed: string[] = [];
  for (const [where, r] of parts) {
    if (r.kind === "cleared") {
      cleared = true;
      printCleared(deps, card, r.expired, r.kept, where);
    } else if (r.kind === "failed") {
      failed.push(
        where === HQ_MACHINE
          ? `the HQ store (${r.reason})`
          : `the Engineer host ${where} store (${r.reason})`,
      );
    }
  }
  if (cleared) await commentReset(deps, config, home, store, card, role, project);
  if (failed.length > 0) {
    deps.err(`verify ${card}: partial reset: could not clear ${failed.join("; and ")}\n`);
    return EXIT_FAIL;
  }
  if (!cleared) deps.out(NOT_BLOCKED(card));
  return EXIT_OK;
}

/** `--request-reset`: stores the request of the card's newest blocked end. */
function requestResetOf(
  store: Store,
  card: CardId,
  cause: string | undefined,
  deps: CliDeps,
): number {
  const req = store.requestVerifyReset(card, cause ?? null);
  if (req === null) {
    deps.err(`devd verify: ${card}: no blocked end to reset for\n`);
    return EXIT_FAIL;
  }
  const need = req.cause === null ? "; it needs a cause" : "";
  deps.out(`verify ${card}: reset request ${req.key} stored${need}\n`);
  return EXIT_OK;
}

/** `--card --cause`: records the cause of the failed full tests for the card's current tree. */
async function causeOf(deps: CliDeps, store: Store, card: CardId, cause: string): Promise<number> {
  const git = deps.git({
    clock: deps.clock,
    logger: new JsonlFileLogger(join(devdHome(deps.env), "devd.log"), deps.clock),
    env: verifyCommandEnv(deps.env),
  });
  const inRepo = repoDeps(deps, cardWorktree(card), "devd verify");
  if (inRepo === null) return EXIT_USAGE;
  const tree = await gitText(git, inRepo.cwd, ["rev-parse", "HEAD^{tree}"]);
  if (tree === null || tree.trim() === "") {
    deps.err(`devd verify: ${card}: cannot read the tree of the worktree\n`);
    return EXIT_FAIL;
  }
  const by = projectCallerId(deps.env) ?? "unknown";
  store.appendEvent(CAUSE_EVENT, { card, tree: tree.trim(), text: cause, by });
  deps.out(`verify ${card}: cause recorded for tree ${tree.trim().slice(0, SHORT)}\n`);
  return EXIT_OK;
}

/** The usage error of a `--request-reset` call, or null. */
function requestError(
  request?: string,
  cause?: string,
  ...others: (string | undefined)[]
): string | null {
  return request === undefined || others.some((o) => o !== undefined)
    ? `devd verify: --cause goes with --request-reset only\n${REQUEST_USAGE}`
    : cause !== undefined && cause.trim() === ""
      ? `devd verify: --cause is empty\n${REQUEST_USAGE}`
      : null;
}

/** The usage error of these flags, or null when they are one of the two forms. */
function flagError(
  card?: string,
  check?: string,
  reset?: string,
  requestReset?: string,
  cause?: string,
): string | null {
  if (requestReset === undefined && cause !== undefined && card !== undefined) {
    if (check !== undefined || reset !== undefined)
      return `devd verify: --cause takes no other flag\n${CAUSE_USAGE}`;
    return cause.trim() === "" ? `devd verify: --cause is empty\n${CAUSE_USAGE}` : null;
  }
  if (requestReset !== undefined || cause !== undefined)
    return requestError(requestReset, cause, card, check, reset);
  if (reset !== undefined) {
    return card === undefined && check === undefined
      ? null
      : `devd verify: --reset takes no other flag\n${RESET_USAGE}`;
  }
  return card === undefined ? USAGE : null;
}

/**
 * Releases each unsettled verify row of the card whose own process is gone, and prints one
 * line per row it released. A row with no stored pid is kept. Returns how many it released.
 */
export function releaseDeadRows(
  store: Store,
  card: CardId,
  deps: Pick<CliDeps, "out">,
  isAlive: (pid: number) => boolean = processAlive,
): number {
  let released = 0;
  for (const { admitted, pid } of store.openVerifies(card)) {
    if (pid === null || isAlive(pid)) continue;
    if (!store.releaseVerifyOpen(card, admitted)) continue;
    deps.out(`verify: ${card}: released a running row whose process is gone\n`);
    released++;
  }
  return released;
}

const MISMATCH: "version-mismatch" = "version-mismatch";

/** The `next:` text of a verify that failed: what the Engineer may do now. */
export function nextAction(card: CardId, error: VerifyError, overLimit: boolean): string {
  if (overLimit)
    return `ask a TL or EM to reset the verification budget, or request a reset with devd verify --request-reset ${card} --cause <cause>`;
  return waitHint(error) ?? "correct the issue and rerun verification";
}

/** The next step of a failure that clears with time, or null for any other failure. */
function waitHint(error: VerifyError): string | null {
  if (error.kind === "interrupted" || error.kind === "gate-busy")
    return "rerun verification when ready";
  if (error.kind === "load" || error.kind === "host-loaded")
    return "wait for host load to fall, then rerun verification";
  if (error.kind === "hq-failed" && error.cause === "version-mismatch")
    return "update devd on this machine, then rerun verification";
  return null;
}

function printCountedDiagnostic(
  deps: CliDeps,
  card: CardId,
  error: VerifyError,
  failed: boolean,
  budget: { failures: number; running: number },
  limit: number,
): void {
  const subtype =
    error.kind === "no-proof" ? ` (${error.subtype ?? "unknown"}, ${error.side})` : "";
  const action = nextAction(card, error, budget.failures >= limit);
  deps.err(
    `devd verify: ${card}: ${error.kind}${subtype}; counted: ${failed ? "yes" : "no"}; failed ${budget.failures}, running ${budget.running}, limit ${limit}; next: ${action}\n`,
  );
}

/**
 * Runs one verify of a counted card. The admission and the count are store steps, so
 * concurrent commands never start more verifies than the cap allows.
 */
export async function countedVerify(
  store: Store,
  card: CardId,
  run: () => Promise<VerifyOutcome>,
  deps: CliDeps,
  pinned: () => boolean = () => false,
  limit = VERIFY_FAIL_CAP,
  isAlive: (pid: number) => boolean = processAlive,
): Promise<VerifyOutcome | number> {
  releaseDeadRows(store, card, deps, isAlive);
  const { admitted, budget, alreadyRunning } = store.admitVerify(card, process.pid, limit, isAlive);
  if (alreadyRunning !== undefined) {
    deps.err(
      `devd verify: ${card}: already-running (pid ${alreadyRunning.pid ?? "unknown"}); counted: no; next: wait for the running verification to finish\n`,
    );
    return EXIT_FAIL;
  }
  if (admitted === null) {
    deps.err(
      `devd verify: ${card}: stage not started; side: unknown; counted: no; failed ${budget.failures}, running ${budget.running}, limit ${limit}\n`,
    );
    deps.err(
      budget.blocked
        ? `devd verify: ${card}: next: ask a TL or EM to reset, or run devd verify --request-reset ${card} --cause <cause>\n`
        : `devd verify: ${card}: next: wait for running verifications to finish\n`,
    );
    deps.err(
      budget.blocked
        ? `devd verify: ${card}: blocked after ${limit} failed verifies; ` +
            `a human resets it with devd verify --reset ${card}\n`
        : `devd verify: ${card}: ${budget.failures} failed and ${budget.running} running verifies ` +
            `already reach the cap of ${limit}; rerun when they end\n`,
    );
    return EXIT_FAIL;
  }
  let outcome: VerifyOutcome | undefined;
  try {
    outcome = await run();
    return outcome;
  } finally {
    // A verify that met a newer HQ is not counted: the run is repeated with the updated devd.
    const failed =
      outcome?.error != null &&
      VERIFY_COUNTS[outcome.error.kind] &&
      !pinned() &&
      deps.hqAhead?.ahead == null;
    const after = store.settleVerify(
      card,
      admitted,
      failed,
      outcome?.error?.kind === "load" ? "load" : undefined,
      limit,
    );
    // A counted full failure holds the same tree until a cause is recorded.
    if (
      outcome?.causeGate !== true &&
      failed &&
      outcome?.error?.kind === "tests-failed" &&
      outcome.stage === "full" &&
      outcome.result != null
    )
      store.appendEvent(FULL_FAILED_EVENT, { card, tree: outcome.result.tree_id });
    if (outcome?.error != null)
      printCountedDiagnostic(deps, card, outcome.error, failed, after, limit);
    if (failed && after.blocked)
      deps.err(`devd verify: ${card}: blocked after ${after.failures} failed verifies\n`);
  }
}

/** The machine type from the GCE metadata server, e.g. `c4d-standard-8`; null off GCE or on a slow answer. */
async function gceMachineType(): Promise<string | null> {
  try {
    const res = await fetch(
      "http://metadata.google.internal/computeMetadata/v1/instance/machine-type",
      {
        headers: { "Metadata-Flavor": "Google" },
        signal: AbortSignal.timeout(1000),
      },
    );
    if (!res.ok) return null;
    return (await res.text()).trim().split("/").at(-1) || null;
  } catch {
    return null;
  }
}

function verifyDepsOf(
  deps: CliDeps,
  config: Config,
  home: string,
  store: Store,
  tell: typeof tellCommand,
  events?: EventSink,
  baseTestRun?: typeof run,
): VerifyDeps {
  return {
    clock: deps.clock,
    logger: new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock),
    env: verifyCommandEnv(deps.env),
    store,
    needs: needsOf(deps, store),
    events: events ?? eventsOf(deps, store),
    lockDir: join(home, "locks"),
    notice: noticeOf(deps),
    machineType: gceMachineType,
    onGateTimeout: async () => {
      try {
        const code = await tell(
          [
            "em",
            "BLOCKED: verify exhausted its gate lock wait on this host; the holder is still busy.",
          ],
          { ...deps, err: noticeOf(deps), noRecover: true },
        );
        if (code !== EXIT_OK)
          noticeOf(deps)("devd verify: failed to notify EM about gate wait timeout\n");
      } catch (e) {
        noticeOf(deps)(`devd verify: failed to notify EM about gate wait timeout: ${String(e)}\n`);
      }
    },
    gitTimeoutMs: deps.gitTimeoutMs,
    baseRed: verifyBaseRed({
      store,
      env: verifyCommandEnv(deps.env),
      clock: deps.clock,
      logger: new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock),
      timeoutMs: (config.tick?.base_red_timeout_seconds ?? 600) * 1000,
      incidents: incidentsOf(deps, store),
      warn: noticeOf(deps),
      ...(baseTestRun === undefined ? {} : { testRun: baseTestRun }),
    }),
    syncDefault: async (card, cwd) => {
      const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
      const res = await syncWithDefault(
        { card, cwd },
        {
          git: deps.git({
            clock: deps.clock,
            logger,
            env: verifyCommandEnv(deps.env),
          }),
          logger,
          store,
          reviews: reviewLedgerOf(deps, store),
          lockDir: join(home, "locks"),
          clock: deps.clock,
        },
      );
      return res.ok ? res : err({ code: res.error.code, detail: res.error.detail });
    },
    cardKey: (card) =>
      cardKeyOf(store, card, {
        clock: deps.clock,
        logger: new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock),
      }),
    reviewPassed: async (card, base, tree) => {
      try {
        return (await reviewLedgerOf(deps, store).reviewPassed(card, base, tree)) === true;
      } catch (e) {
        // No answer from the ledger: whether a PASS exists is not known, and the reason is kept.
        const unknown = e instanceof Error ? e.message : String(e);
        return e instanceof HqLedgerError && e.mismatch
          ? { unknown, cause: MISMATCH }
          : { unknown };
      }
    },
  };
}

type Open = {
  readonly config: Config;
  readonly home: string;
  readonly store: Store;
  readonly execRepo?: VerifyDeps["execRepo"];
  /** Runs the repo's commands in the Claude sandbox runtime; set on a standalone macOS install. */
  readonly repoSandbox?: typeof run;
  readonly checkSynced?: boolean;
  readonly snapshot?: VerifyDeps["snapshot"];
};

/** Records the repair of an out-of-scope gate failure as a follow-up; its id, or null when it was not saved. */
async function addFollowup(
  deps: CliDeps,
  card: CardId,
  pinned: Pinned,
  error: VerifyError,
): Promise<number | null> {
  const output = "output" in error ? error.output : "";
  const command =
    error.kind === "tests-failed" && error.command !== undefined
      ? error.command
      : describeVerifyError(error);
  const lines = output.split("\n").map((l) => l.trim());
  const firstLine =
    pinned.tests[0] ??
    lines.find((l) => l !== "" && !l.startsWith("test-run FAILED")) ??
    "no output";
  const text = `unrelated gate failure: ${command} failed in ${pinned.files.join(", ")}: ${firstLine}`;
  let printed = "";
  const code = await followupCommand(["add", "--card", card, text], {
    ...deps,
    out: (t) => {
      printed += t;
    },
    err: () => {},
  });
  const id = Number(printed.trim());
  return code === EXIT_OK && Number.isInteger(id) ? id : null;
}

/** Ends a verify whose only failures are pinned tests outside the card: one ask to the TL. */
async function pinnedAsk(
  deps: CliDeps,
  store: Store,
  card: CardId,
  pinned: Pinned,
  error: VerifyError,
): Promise<number> {
  const files = pinned.files.join(", ");
  deps.err(failedText(card, error));
  deps.out(
    `verify ${card}: pinned-outside-scope: the gate fails only in test file(s) outside the card's Files list: ${files}\n`,
  );
  const events = store.cardEvents(card).filter((e) => e.data.files === files);
  const known = () => events.findLast((e) => typeof e.data.followup === "number")?.data.followup;
  const named = (id: number) =>
    deps.out(`verify ${card}: the repair is follow-up ${id}; file it as a card\n`);
  // The last claim stands unless a failed send came after it.
  const last = events.findLast((e) => PINNED_KINDS.includes(e.kind));
  if (last?.kind === PINNED_EVENT) {
    const stored = known();
    if (typeof stored === "number") named(stored);
    deps.out(`verify ${card}: the TL was asked about these tests already\n`);
    return EXIT_FAIL;
  }
  if (last?.kind === PINNED_UNSAVED) {
    // The ask went out without a follow-up: this verify saves it, and asks no second time.
    // The retry is reserved first, so a concurrent verify sees a claim and adds nothing.
    store.appendEvent(PINNED_EVENT, { card, files });
    const saved = await addFollowup(deps, card, pinned, error);
    if (saved === null) {
      store.appendEvent(PINNED_UNSAVED, { card, files });
      deps.err(`verify ${card}: the repair follow-up was not recorded\n`);
    } else {
      store.appendEvent(PINNED_EVENT, { card, files, followup: saved });
      named(saved);
    }
    deps.out(`verify ${card}: the TL was asked about these tests already\n`);
    return EXIT_FAIL;
  }
  // The claim comes first, with no await between the check and it, so a concurrent verify
  // sees it and neither adds a follow-up nor asks. A failed send releases it.
  store.appendEvent(PINNED_EVENT, { card, files });
  // A released claim keeps its follow-up: the retry names it and adds no second one.
  const earlier = known();
  const followup =
    typeof earlier === "number" ? earlier : await addFollowup(deps, card, pinned, error);
  if (followup === null) {
    store.appendEvent(PINNED_UNSAVED, { card, files });
    deps.err(`verify ${card}: the repair follow-up was not recorded; the next verify retries it\n`);
  } else {
    store.appendEvent(PINNED_EVENT, { card, files, followup });
    named(followup);
  }
  const checks = pinned.tests.length > 0 ? `; the pin it checks: ${pinned.tests.join("; ")}` : "";
  const note =
    followup === null
      ? ""
      : ` The repair is recorded as follow-up ${followup}: file it as a card with its own gates.`;
  const text =
    `Card ${card} cannot pass the gate: the only failing test file(s) lie outside its Files list: ${files}${checks}. ` +
    `The Engineer may not edit them.${note} Decide: widen the card's Files list or change the pin.`;
  const sent = await askCommand(["tl", text], { ...deps, noRecover: true });
  if (sent !== EXIT_OK)
    store.appendEvent(PINNED_FAILED, { card, files, ...(followup === null ? {} : { followup }) });
  return EXIT_FAIL;
}

/** Prints the row scope of the card; the exit code when a row of another file changed, else null. */
export async function checkRowScope(
  deps: CliDeps,
  store: Store,
  card: CardId,
  logger: JsonlFileLogger,
  base?: string,
): Promise<number | null> {
  const scope = await rowScope(
    filesListed(store.latestCardText(card)?.description ?? ""),
    deps.git({ clock: deps.clock, logger, env: verifyCommandEnv(deps.env) }),
    deps.cwd,
    base,
  );
  if (scope === null) return null;
  deps.out(rowScopeLine(card, scope));
  if (scope.refused.length === 0) return null;
  const refused = outOfScopeRefusal(card, scope.refused);
  deps.err(`verify ${card}: ${refused.detail}\n`);
  openRefusalBlocker(store, store.newestEngineerSession(card)?.project, card, refused);
  return EXIT_FAIL;
}

/** The refusal of a branch that changes rows of files that the card's `## Files` leaves out. */
export function outOfScopeRefusal(card: string, files: readonly string[]): Refusal {
  const list = files.join(", ");
  return typedRefusal(
    "out-of-scope",
    "verify.out-of-scope",
    cardEdit(`add ${list} to the \`## Files\` list of ${card}, or revert the rows of these files`),
    `out of scope: the branch changes row(s) of other files: ${list}`,
    "a branch that changes only the files the card lists",
    `run devd stuck to ask the TL to add ${list} to the card's file list, or revert them`,
  );
}

/** True, after telling why, when the check file cannot be read or is invalid. */
function checkUnreadable(deps: CliDeps, card: CardId, checkPath: string): boolean {
  const parsed = readCheck(checkPath);
  if (parsed.ok) return false;
  if (parsed.error.kind !== "check-unreadable" && parsed.error.kind !== "check-invalid")
    return false;
  deps.err(failedText(card, parsed.error));
  return true;
}

/** The commit the `--base` value names, undefined without the flag, or "refused" after telling why. */
async function resolveBase(
  deps: CliDeps,
  logger: JsonlFileLogger,
  flag: string | undefined,
): Promise<string | undefined> {
  if (flag === undefined) return undefined;
  const git = deps.git({
    clock: deps.clock,
    logger,
    env: verifyCommandEnv(deps.env),
  });
  const ref = `${flag}^{commit}`;
  const sha = flag.startsWith("-")
    ? null
    : await gitText(git, deps.cwd, ["rev-parse", "--verify", "--quiet", ref]);
  if (sha === null || sha.trim() === "") {
    deps.err(`devd verify: --base ${flag} names no commit\n`);
    return "refused";
  }
  return sha.trim();
}

/** The usage error of the flags of `--has-pass`, or null when they are valid. */
function hasPassFlagsError(f: z.infer<typeof VerifyFlags>): string | null {
  const other =
    f.full === true ||
    f.check !== undefined ||
    f.base !== undefined ||
    f.reset !== undefined ||
    f["request-reset"] !== undefined ||
    f.cause !== undefined ||
    f.commit?.startsWith("-") === true;
  return f.card === undefined || other ? HAS_PASS_USAGE : null;
}

/** The usage error of the parsed flags, or null when they are valid. */
function flagsError(f: z.infer<typeof VerifyFlags>): string | null {
  if (f.project !== undefined && f.reset === undefined)
    return "devd verify: --project goes with --reset only\n";
  if (f.commit !== undefined && f["has-pass"] !== true) return HAS_PASS_USAGE;
  if (f["has-pass"] === true) return hasPassFlagsError(f);
  const requestReset = f["request-reset"];
  if (f.full === true) {
    const other = f.reset !== undefined || requestReset !== undefined || f.cause !== undefined;
    return f.card === undefined || other ? FULL_USAGE : null;
  }
  const baseNeedsCheck =
    f.base !== undefined &&
    (f.card === undefined ||
      f.check === undefined ||
      f.reset !== undefined ||
      requestReset !== undefined ||
      f.cause !== undefined);
  return baseNeedsCheck ? USAGE : flagError(f.card, f.check, f.reset, requestReset, f.cause);
}

/** `--has-pass`: prints whether a full PASS holds for the head tree; exit 0 when it does. */
async function hasPassOf(
  deps: CliDeps,
  config: Config,
  home: string,
  store: Store,
  card: CardId,
  tell: typeof tellCommand,
  commit?: string,
): Promise<number> {
  const inRepo = repoDeps(deps, cardWorktree(card), "devd verify");
  if (inRepo === null) return EXIT_USAGE;
  const answer = await hasFullPass(
    verifyDepsOf(inRepo, config, home, store, tell),
    card,
    inRepo.cwd,
    commit,
  );
  deps.out(`${answer.text}\n`);
  return answer.pass ? EXIT_OK : EXIT_FAIL;
}

/**
 * The event sink of a verify on a worker whose config has an hq block: it reaches HQ with or
 * without a session (D1). `reached` is false when the call was not possible or HQ did not take an event.
 */
function hqSinkOf(
  deps: CliDeps,
  config: Config,
): {
  readonly events: EventSink | undefined;
  readonly reached: () => boolean;
  /** Stores the verification row of one stage on HQ; a failure is noticed and ends `reached`. */
  readonly storeRow: (row: VerificationRow, stage: VerifyStage, repoKey: string) => Promise<void>;
} {
  const call = config.hq === undefined ? null : (hqCallOf(deps) ?? hqCallFor(deps));
  // Only the event that carries the result decides: an earlier event HQ refused does not.
  let reached = call !== null;
  const events: EventSink | undefined =
    call === null
      ? undefined
      : {
          append: async (kind, data) => {
            let failed = false;
            await hqEventSink(call, deps.clock, (line) => {
              failed = true;
              noticeOf(deps)(line);
            }).append(kind, data);
            if (kind === "verify.attempt") reached = !failed;
          },
        };
  const storeRow = async (row: VerificationRow, stage: VerifyStage, repoKey: string) => {
    if (call === null) return;
    const res = await hqStore(call, deps.clock, HQ_OPS, "recordVerification", {
      row,
      stage,
      repo_key: repoKey,
    });
    // The stored row is what the gates read, so its acknowledgment decides, not the event.
    reached = res.ok;
    if (res.ok) return;
    noticeOf(deps)(`could not store the ${stage} result on HQ: ${res.error.message}\n`);
  };
  return { events, reached: () => reached, storeRow };
}

/** A stage 1 row carried in this call is what HQ's review and ship gates read first. */
async function sendCarriedStatic(
  store: Store,
  card: CardId,
  outcome: VerifyOutcome,
  hq: { readonly storeRow: (r: VerificationRow, s: VerifyStage, k: string) => Promise<void> },
): Promise<void> {
  if (outcome.carriedStatic === undefined) return;
  const { base, tree } = outcome.carriedStatic;
  const carried = store.getVerification(card, base, tree, "static", "");
  if (carried !== null) await hq.storeRow(carried, "static", "");
}

/** The gates on HQ read the stored row, so the row of the stage this run settled goes there. */
async function sendResultToHq(
  deps: CliDeps,
  store: Store,
  card: CardId,
  outcome: VerifyOutcome,
  full: boolean,
  hq: { readonly storeRow: (r: VerificationRow, s: VerifyStage, k: string) => Promise<void> },
): Promise<void> {
  if (outcome.result === null) return;
  const stage = outcome.stage ?? (full ? "full" : "static");
  const { base_commit: base, tree_id: tree } = outcome.result;
  for (const key of ["", repoKeyOf(deps.cwd)]) {
    const row = store.getVerification(card, base, tree, stage, key);
    if (row === null) continue;
    await hq.storeRow(row, stage, key);
    return;
  }
}

/** One counted verify of `card` and its output; the exit code. */
async function verifyOne(
  deps: CliDeps,
  open: Open,
  card: CardId,
  check: string | undefined,
  baseFlag?: string,
  full = false,
  tell: typeof tellCommand = tellCommand,
): Promise<number> {
  const { config, home, store, snapshot } = open;
  const execRepo = open.execRepo ?? open.repoSandbox;
  const checkPath = check === undefined ? undefined : resolve(deps.cwd, check);
  // A check file that cannot be read is no verify: it takes no slot and changes no count.
  if (!full && checkPath !== undefined && checkUnreadable(deps, card, checkPath)) return EXIT_USAGE;
  const gitLogger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  const base = await resolveBase(deps, gitLogger, baseFlag);
  if (base === "refused") return EXIT_USAGE;
  const refusal = await checkRowScope(deps, store, card, gitLogger, base);
  if (refusal !== null) return refusal;
  // The resource gate comes before the slot: a run that waits is not counted.
  const held = await waitForGate(deps, store, card);
  if (held !== null) return held;
  let pinned: Pinned | null = null;
  const hq = hqSinkOf(deps, config);
  const run = async () => {
    const { syncDefault, ...verifyDeps } = verifyDepsOf(
      deps,
      config,
      home,
      store,
      tell,
      hq.events,
      open.repoSandbox,
    );
    const res = await (deps.verifyCard ?? verifyCard)(
      {
        card,
        ...(checkPath === undefined ? {} : { checkPath }),
        stage: full ? "full" : "static",
        cwd: deps.cwd,
        ...(base === undefined ? {} : { base }),
      },
      {
        ...verifyDeps,
        ...(open.checkSynced === true || syncDefault === undefined ? {} : { syncDefault }),
        ...(execRepo === undefined ? {} : { execRepo }),
        snapshot,
      },
    );
    if (res.error?.kind === "tests-failed")
      pinned = await pinnedOutside(
        store.latestCardText(card)?.description,
        res.error.output,
        deps.git({
          clock: deps.clock,
          logger: gitLogger,
          env: verifyCommandEnv(deps.env),
        }),
        deps.cwd,
        base,
      );
    return res;
  };
  const outcome = await countedVerify(
    store,
    card,
    run,
    deps,
    () => pinned !== null,
    config.verify_failure_limit ?? VERIFY_FAIL_CAP,
  );
  if (typeof outcome === "number") return outcome;
  await sendCarriedStatic(store, card, outcome, hq);
  if (pinned !== null && outcome.error !== null)
    return pinnedAsk(deps, store, card, pinned, outcome.error);
  const code = printOutcome(deps, card, outcome, full ? "full" : "static");
  await sendResultToHq(deps, store, card, outcome, full, hq);
  // Say where the result went when it did not reach HQ.
  if (config.hq !== undefined && !hq.reached())
    deps.err(`devd verify: ${card}: result stored only on ${hostname()}; HQ does not see it\n`);
  return code;
}

/** Run normal verification on the trusted worker with repository commands sandboxed. */
export async function verifyOnCodexWorker(
  deps: CliDeps,
  open: Open,
  card: CardId,
  request: CodexVerifyInput,
  commit: string,
  onMovedBase: (plan: CodexRebasePlan) => Promise<number>,
): Promise<number> {
  const codex = Bun.which("codex", { PATH: deps.env.PATH ?? "" });
  if (codex === null) {
    deps.err("devd verify: Codex is unavailable on this worker\n");
    return EXIT_FAIL;
  }
  let scratch: string | undefined;
  let comparisonRoot: string | undefined;
  try {
    const root = realpathSync(deps.cwd);
    const check =
      request.check === undefined ? undefined : readCodexVerifyCheck(root, request.check);
    const stop = await stopBeforeAdmission(open.store, deps);
    if (stop !== null) return stop;
    if (request.base === undefined) {
      const planned = await planCodexVerifyBase(deps, open, root, card, onMovedBase);
      if (planned !== null) return planned;
    }
    scratch = devdTemp("codex-verify", pidOwner(), { env: deps.env });
    comparisonRoot = devdTemp("codex-verify-base", pidOwner(), { env: deps.env });
    mkdirSync(join(scratch, "codex"));
    return await verifyCodexSnapshot(deps, open, card, request, {
      root,
      check,
      commit,
      scratch,
      comparisonRoot,
      codex,
    });
  } catch (cause) {
    deps.err(`devd verify: ${String(cause)}\n`);
    return EXIT_FAIL;
  } finally {
    for (const dir of [scratch, comparisonRoot])
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}

async function verifyCodexSnapshot(
  deps: CliDeps,
  open: Open,
  card: CardId,
  request: CodexVerifyInput,
  preparation: {
    readonly root: string;
    readonly check: Buffer | undefined;
    readonly commit: string;
    readonly scratch: string;
    readonly comparisonRoot: string;
    readonly codex: string;
  },
): Promise<number> {
  const { root, check, commit, scratch, comparisonRoot, codex } = preparation;
  const logger = new JsonlFileLogger(join(open.home, "devd.log"), deps.clock);
  const git = deps.git({
    logger,
    clock: deps.clock,
    env: {
      PATH: deps.env.PATH ?? "/usr/bin:/bin",
      HOME: scratch,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
    },
  });
  const common = await gitText(git, root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (common === null) throw new Error("cannot find the assigned checkout's Git directory");
  const configPath = join(dirname(common.trim()), ".devd", "config.json");
  const config = loadRepoConfig(configPath, root);
  if (!config.ok) throw new Error(describeConfigError(config.error));
  const splitTest = requireSystemdPass(open.home, commit, config.value.test, request.full);
  if (request.base?.startsWith("-")) throw new Error("invalid verification base");
  const snapshot = await prepareCodexVerifySnapshot(git, {
    source: root,
    scratch,
    head: commit,
    defaultBranch: config.value.default_branch,
    ...(request.base === undefined ? {} : { base: request.base }),
    config: readFileSync(configPath, "utf8"),
  });
  let snapshotCheck: string | undefined;
  if (check !== undefined) {
    snapshotCheck = join(scratch, "check.json");
    writeFileSync(snapshotCheck, check, { flag: "wx", mode: 0o600 });
  }
  const audit = config.value.verify?.bun_audit;
  if (audit !== undefined) {
    const bun = Bun.which("bun", { PATH: deps.env.PATH ?? "" });
    if (bun === null) throw new Error("Bun is required for the submitted dependency audit");
    const output = await auditCodexVerifyDependencies(
      git,
      snapshot,
      scratch,
      commit,
      bun,
      audit.ignore,
      {
        logger,
        clock: deps.clock,
      },
    );
    deps.out(output);
  }
  const cache = config.value.verify?.codex_bun_cache;
  if (cache !== undefined) stageCodexVerifyBunCache(cache, scratch);
  const ownerScanned = await scanCodexVerifyOwnerRules(
    git,
    snapshot,
    commit,
    join(open.home, "owner-scan.rules"),
    config.value.test?.includes("--without-systemd"),
  );
  if (ownerScanned) deps.out("Submitted owner-identifier scan passed.\n");
  const execRepo = sandboxCodexVerify(
    codex,
    scratch,
    open.config.engineer_runners?.codex?.network_access === true,
    undefined,
    join(snapshot, ".git"),
    audit !== undefined,
    process.platform,
    ownerScanned,
    comparisonRoot,
  );
  return await verifyOne(
    { ...deps, cwd: snapshot },
    {
      ...open,
      execRepo,
      checkSynced: true,
      snapshot: {
        source: root,
        gateId: gateKey(),
        comparisonRoot,
        requireFreshFull: splitTest,
      },
    },
    card,
    snapshotCheck,
    request.base === undefined ? undefined : `refs/remotes/origin/${config.value.default_branch}`,
    request.full,
  );
}

async function planCodexVerifyBase(
  deps: CliDeps,
  open: Open,
  root: string,
  card: CardId,
  onMovedBase: (plan: CodexRebasePlan) => Promise<number>,
): Promise<number | null> {
  const logger = new JsonlFileLogger(
    open.config.log_path ?? join(open.home, "devd.log"),
    deps.clock,
  );
  const planned = await syncWithDefault(
    { card, cwd: root, planOnly: true },
    {
      git: deps.git({ clock: deps.clock, logger, env: verifyCommandEnv(deps.env) }),
      logger,
      store: open.store,
      lockDir: join(open.home, "locks"),
      clock: deps.clock,
    },
  );
  if (!planned.ok) {
    deps.err(`devd verify: ${planned.error.detail}\n`);
    return EXIT_FAIL;
  }
  if (planned.value.move !== undefined) {
    return await onMovedBase(planned.value.move);
  }
  return null;
}

function verifyFailureSide(error: VerifyError): string {
  if (error.kind === "no-proof") return error.side;
  if (error.kind === "passes-on-base") return "base";
  if (error.kind === "fails-on-head") return "head";
  return "unknown";
}

/** Prints the end of a verify call; the exit code. */
function printOutcome(
  deps: CliDeps,
  card: CardId,
  outcome: VerifyOutcome,
  stage: VerifyStage,
): number {
  if (outcome.inputs !== undefined) deps.out(`verify inputs: ${outcome.inputs.join(",")}\n`);
  if (outcome.scope?.line != null) deps.out(`verify ${card}: ${outcome.scope.line}\n`);
  if (outcome.staticNote !== undefined) deps.out(outcome.staticNote);
  if (outcome.fullReused === true && outcome.result !== null) {
    deps.out(
      `devd verify: ${card}: full PASS already stored for tree ${outcome.result.tree_id.slice(0, 12)}; no command run\n`,
    );
    return EXIT_OK;
  }
  if (outcome.error !== null) {
    const side = verifyFailureSide(outcome.error);
    deps.err(
      `devd verify: ${card}: stage ${stage === "full" ? "2 (full)" : "1 (static)"}; side: ${side}\n`,
    );
    deps.err(failedText(card, outcome.error));
    if (outcome.error.kind === "host-loaded" || outcome.error.kind === "load")
      return EXIT_HOST_LOADED;
    return isInputError(outcome.error) ? EXIT_USAGE : EXIT_FAIL;
  }
  if (outcome.result !== null)
    deps.out(
      passedLine(outcome.result) +
        loadLine(outcome.result) +
        stageLine(card, stage, outcome.missing ?? []),
    );
  return EXIT_OK;
}

/** The refusal of a verify by a session that has an unread tell from its TL. */
export function unreadTellRefusal(ids: readonly number[]): Refusal {
  return typedRefusal(
    "unread-tl-tell",
    "verify.unread-tl-tell",
    configCommand("devd inbox"),
    `devd verify: refused: unread tell from your TL; run \`devd inbox\` and read it first (ids: ${ids.join(", ")})`,
    "a session with no unread tell from its TL",
    "run devd inbox and read the tell, then run devd verify again",
  );
}

/** True after it prints the refusal: the session has an unread tell from its TL. */
async function refusedForUnreadTell(store: Store, deps: CliDeps): Promise<boolean> {
  const unread = await unreadTlTells(store, deps);
  if (unread === null || unread.length === 0) return false;
  const refused = unreadTellRefusal(unread);
  deps.err(`${refused.detail}\n`);
  // The refused session's own card and project own the blocker; a call outside a session has none.
  const id = projectCallerId(deps.env);
  const row = id === undefined ? null : store.getSession(id);
  if (row?.card_id != null) openRefusalBlocker(store, row.project, row.card_id, refused);
  return true;
}

/**
 * The ids of the unacked tells to the calling session from its own TL. The inbox lives on HQ,
 * so a call from a worker asks HQ; null when HQ cannot say, and verify then goes on as before. None outside a session.
 */
async function unreadTlTells(store: Store, deps: CliDeps): Promise<number[] | null> {
  const hq = hqCallOf(deps);
  if (hq !== null) {
    const res = await hqStore(hq, deps.clock, HQ_OPS, "unreadTlTells", {});
    return res.ok ? z.object({ ids: z.array(z.number()) }).parse(res.value).ids : null;
  }
  return unackedTlTellsOf(deps.env, store);
}

/** The exit when the verify must not be admitted: an unread TL tell, or a newer HQ. */
async function stopBeforeAdmission(store: Store, deps: CliDeps): Promise<number | null> {
  if (await refusedForUnreadTell(store, deps)) return EXIT_FAIL;
  // HQ turned newer since the command started: stop before the verify is admitted.
  return deps.hqAhead?.ahead == null ? null : EXIT_HQ_AHEAD_BEFORE_RUN;
}

async function prepareVerifyCommit(
  flags: z.infer<typeof VerifyFlags>,
  deps: CliDeps,
): Promise<number | null> {
  if (
    deps.env[CODEX_ENGINEER_VARIABLE] !== "1" ||
    flags.card === undefined ||
    flags.reset !== undefined ||
    flags["request-reset"] !== undefined ||
    flags.cause !== undefined ||
    flags["has-pass"] === true
  )
    return null;
  return publishBeforeCodexGate(deps, flags.card, {
    full: flags.full === true,
    ...(flags.check === undefined ? {} : { check: resolve(deps.cwd, flags.check) }),
    ...(flags.base === undefined ? {} : { base: flags.base }),
  });
}

/**
 * On a standalone macOS install, the runner that sends each repo command through `srt`; an
 * exit code when `srt` is missing, before any repo command runs. Nothing on another platform,
 * on a fleet install or when the caller gave its own runner (the Codex snapshot path).
 */
function repoSandboxOf(deps: CliDeps, open: Open): { readonly repoSandbox?: typeof run } | number {
  const { config, home } = open;
  if ((deps.platform ?? process.platform) !== "darwin" || !standaloneInstall(config)) return {};
  if (open.execRepo !== undefined || open.repoSandbox !== undefined) return {};
  const srt = Bun.which("srt", { PATH: deps.env.PATH ?? "" });
  if (srt === null) {
    deps.err(
      "devd verify: srt is not on PATH, so the repo commands cannot run in the sandbox: install it with `bun add -g @anthropic-ai/sandbox-runtime`\n",
    );
    return EXIT_FAIL;
  }
  const project = deps.env.DEVD_PROJECT || sessionProject(config, home, deps).project;
  const extraWritable = engineerWritablePaths(config, "engineer", project);
  return {
    repoSandbox: srtRun({
      srt,
      ...(deps.exec === undefined ? {} : { exec: deps.exec }),
      tmp: devdTemp("verify-srt", pidOwner(), { env: deps.env }),
      // Outside the write roots, so a repo command cannot replace a settings file.
      settingsDir: devdTemp("verify-srt-settings", pidOwner(), { env: deps.env }),
      extraWritable,
      allowedHosts: config.sessions?.engineer?.allowed_hosts ?? [],
      home: deps.env.HOME,
    }),
  };
}

/** The counted verify of a card in its worktree, once no unread tell or newer HQ stops it. */
async function verifyChecked(
  deps: CliDeps,
  open: Open,
  card: CardId,
  check: string | undefined,
  base: string | undefined,
  full: boolean,
  tell: typeof tellCommand,
): Promise<number> {
  const stop = await stopBeforeAdmission(open.store, deps);
  if (stop !== null) return stop;
  // The check file is the caller's; the verify runs in the card's worktree.
  const inRepo = repoDeps(deps, cardWorktree(card), "devd verify");
  if (inRepo === null) return EXIT_USAGE;
  const checkPath = check === undefined ? undefined : resolve(deps.cwd, check);
  const sandbox = repoSandboxOf(deps, open);
  if (typeof sandbox === "number") return sandbox;
  return verifyOne(inRepo, { ...open, ...sandbox }, card, checkPath, base, full, tell);
}

/**
 * The exit of a full verify that runs in its own unit (outside a session) or whose output goes
 * to the log of the outer call; null when this call runs in-process as usual.
 */
async function detachOrLog(
  args: readonly string[],
  flags: z.infer<typeof VerifyFlags>,
  home: string,
  config: Config,
  deps: CliDeps,
  tell: typeof tellCommand,
): Promise<number | null> {
  const logFile = deps.env[LOG_VARIABLE];
  if (logFile !== undefined && logFile !== "" && deps.env[DETACHED_VARIABLE] === "1")
    return loggedVerify(logFile, deps, (inner) =>
      verifyUsing(args, { ...inner, env: { ...inner.env, [LOG_VARIABLE]: "" } }, tell),
    );
  const plain =
    flags.card !== undefined &&
    [flags.reset, flags["request-reset"], flags.cause].every((f) => f === undefined) &&
    flags["has-pass"] !== true;
  if (flags.full !== true || !plain || flags.card === undefined || !shouldDetach(deps)) return null;
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  return detachedVerify(args, flags.card, home, deps, logger);
}

/**
 * `devd verify --card <id> --check <file>`, or `--reset <id>`. Prints one line; the full result goes to
 * the store and each call to the log (`log_path`, default `~/.devd/devd.log`).
 */
async function verifyUsing(
  args: readonly string[],
  deps: CliDeps,
  tell: typeof tellCommand,
): Promise<number> {
  if (args[0] === "queue") return verifyQueueCommand(args.slice(1), deps);
  const flags = parseFlags(
    args,
    {
      card: { type: "string" },
      check: { type: "string" },
      reset: { type: "string" },
      project: { type: "string" },
      "request-reset": { type: "string" },
      cause: { type: "string" },
      base: { type: "string" },
      full: { type: "boolean" },
      "has-pass": { type: "boolean" },
      commit: { type: "string" },
    },
    VerifyFlags,
  );
  if (!flags.ok) {
    deps.err(`devd verify: ${flags.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { card, check, reset } = flags.value;
  const requestReset = flags.value["request-reset"];
  const cause = flags.value.cause;
  const base = flags.value.base;
  const full = flags.value.full === true;
  const bad = flagsError(flags.value);
  if (bad !== null) {
    deps.err(bad);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const published =
    (await detachOrLog(args, flags.value, home, config.value, deps, tell)) ??
    (await prepareVerifyCommit(flags.value, deps));
  if (published !== null) return published;
  const store = Store.openIn(home, config.value, deps.clock, storeHooksOf(deps));
  if (!store.ok) {
    deps.err(`devd verify: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    if (requestReset !== undefined) return requestResetOf(store.value, requestReset, cause, deps);
    if (reset !== undefined)
      return await resetOf(store.value, reset, deps, config.value, home, flags.value.project);
    if (card === undefined) return EXIT_USAGE;
    if (cause !== undefined) return await causeOf(deps, store.value, card, cause);
    if (flags.value["has-pass"] === true)
      return await hasPassOf(deps, config.value, home, store.value, card, tell, flags.value.commit);
    return await verifyChecked(
      deps,
      { config: config.value, home, store: store.value },
      card,
      check,
      base,
      full,
      tell,
    );
  } finally {
    store.value.close();
  }
}

export const verifyCommand = (args: readonly string[], deps: CliDeps) =>
  verifyUsing(args, deps, tellCommand);
/** Same CLI with an injected message transport, so recipient and failures are testable. */
export const verifyCommandWithTell =
  (tell: typeof tellCommand) => (args: readonly string[], deps: CliDeps) =>
    verifyUsing(args, deps, tell);
