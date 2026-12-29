/**
 * One command runs a harness trial on a named test machine over SSH:
 * `run.ts --machine <alias> --fixture <name> --prompt <file> [--run-id <uuid>]
 *  [--fork <path>] [--reset-only] [--root <dir>] [--records <dir>] [--report <file>]
 *  [--connection <name> --project <name>] [--binary <f> --installer <f> --plugin <f>]`.
 * It resets the disposable HOME and the fork's default branch, files the card in Linear,
 * writes a trial record, then hands the rest to `runTrial`. It only works under a
 * disposable root and never touches the live devd home. It clones the fork, never upstream.
 * `--reset-only` stops after the reset; the fork comes from `--fork`, else DEVD_E2E_FORK.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { systemClock } from "../../src/core/clock.ts";
import { devdHome, loadConfig } from "../../src/core/config.ts";
import { LinearId } from "../../src/core/ids.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import { run } from "../../src/core/run.ts";
import { linearTrackerLogging } from "../../src/trackers/linear.ts";
import { assertDisposable, type FixtureManifest, type Run, type RunResult } from "./fixture.ts";
import { runTrial } from "./orchestrate.ts";
import { collectProvenance, type Provenance } from "./provenance.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const Manifest = z.object({
  repo: z.string(),
  tag: z.string(),
  sha: z.string(),
  install: z.array(z.string()),
  test: z.array(z.string()),
  limit_s: z.number(),
});
const Record_ = z.object({ card_id: z.string() });
const CardModule = z.record(z.string(), z.unknown());

const USAGE =
  "usage: run.ts --machine <alias> --fixture <name> --prompt <file> [--run-id <uuid>] [--fork <path>] [--reset-only] [--root <dir>] [--records <dir>] [--report <file>] [--connection <name> --project <name>] [--binary <f> --installer <f> --plugin <f>]";

const OPTIONS: Record<string, { type: "string" | "boolean" }> = {
  machine: { type: "string" },
  fixture: { type: "string" },
  prompt: { type: "string" },
  "run-id": { type: "string" },
  fork: { type: "string" },
  "reset-only": { type: "boolean" },
  root: { type: "string" },
  records: { type: "string" },
  report: { type: "string" },
  connection: { type: "string" },
  project: { type: "string" },
  binary: { type: "string" },
  installer: { type: "string" },
  plugin: { type: "string" },
};

/** The one tracker call the runner needs. */
export interface CardFiler {
  createCard(input: {
    title: string;
    description: string;
    project: string;
  }): Promise<{ ok: true; value: { id: string } } | { ok: false }>;
}

export interface RunnerDeps {
  env: Readonly<Record<string, string | undefined>>;
  /** Runs an argv on the named machine (over SSH in production). */
  remote: (machine: string) => Run;
  /** Runs an argv on HQ. */
  local: Run;
  tracker: (connection: string | undefined) => CardFiler;
  /** The tracker state of a card: true when it is in the done state. */
  readCard: (connection: string | undefined, id: string) => Promise<{ done: boolean }>;
  /** Copies the test machine's store file `remotePath` to `localPath` on HQ. */
  fetchStore: (rrun: Run, remotePath: string, localPath: string) => Promise<void>;
  newId: () => string;
  /** Directory of the fixture manifests and card modules. */
  fixturesDir: string;
  cardFor: (fixture: string, runId: string) => Promise<{ title: string; body: string }>;
}

/** Quote one word for a POSIX shell. */
export function shq(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** The commands that make `argv` run on the machine in `cwd`, as one shell line. */
export function remoteLine(argv: string[], cwd?: string): string {
  const cmd = argv.map(shq).join(" ");
  return cwd === undefined ? cmd : `mkdir -p ${shq(cwd)} && cd ${shq(cwd)} && exec ${cmd}`;
}

/** A `Run` over a local process, through the one process runner. */
export const localRun: Run = async (argv, opts) => {
  const [cmd, ...args] = argv;
  if (cmd === undefined) throw new Error("empty argv");
  const res = await run(
    {
      cmd,
      args,
      purpose: "e2e harness",
      timeoutMs: (opts?.timeout_s ?? 3600) * 1000,
      maxOutputBytes: 64 * 1024 * 1024,
      ...(opts?.cwd === undefined ? {} : { cwd: opts.cwd }),
    },
    { clock: systemClock, logger: new MemoryLogger(systemClock) },
  );
  if (!res.ok) throw new Error(`cannot start ${cmd}`);
  const o = res.value;
  const out: RunResult = {
    exit: o.exitCode ?? 1,
    stdout: o.stdout,
    stderr: o.stderr,
    seconds: o.durationMs / 1000,
  };
  if (o.timedOut) out.timed_out = true;
  return out;
};

/** A `Run` that runs every argv on the machine over ssh. */
export function sshRun(
  target: { host: string; user: string; key: string; port?: number | undefined },
  local: Run = localRun,
): Run {
  const key = target.key.startsWith("~/") ? join(homedir(), target.key.slice(2)) : target.key;
  return (argv, opts) =>
    local(
      [
        "ssh",
        "-i",
        key,
        ...(target.port === undefined ? [] : ["-p", String(target.port)]),
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        `${target.user}@${target.host}`,
        remoteLine(argv, opts?.cwd),
      ],
      opts?.timeout_s === undefined ? {} : { timeout_s: opts.timeout_s },
    );
}

async function must(run: Run, argv: string[]): Promise<RunResult> {
  const r = await run(argv);
  if (r.exit !== 0) throw new Error(`${argv.slice(0, 2).join(" ")} failed with exit ${r.exit}`);
  return r;
}

const GUARD =
  'p=$(realpath -m "$1"); d=$(realpath -m "$HOME/.devd"); t=$(realpath -m "$(printenv TMPDIR || echo /tmp)"); ' +
  'case "$p" in "$d"|"$d"/*) exit 1;; esac; case "$p" in "$t"/*) exit 0;; esac; exit 1';

/** Refuse, on the machine, a target that resolves into its live devd home or outside its temp dir. */
async function guardRemote(run: Run, target: string): Promise<void> {
  const r = await run(["sh", "-c", GUARD, "sh", target]);
  if (r.exit !== 0) throw new Error("refused: dir is not disposable on the machine");
}

/** Run every command with the trial HOME, so no tool reads or writes the machine's live state. */
export function withHome(run: Run, home: string): Run {
  return (argv, opts) => run(["env", `HOME=${home}`, ...argv], opts);
}

/** Remove everything in the trial HOME and make it again, empty. */
export async function resetHome(run: Run, home: string): Promise<void> {
  const target = assertDisposable(home);
  await guardRemote(run, target);
  await must(run, ["rm", "-rf", target]);
  await must(run, ["mkdir", "-p", target]);
}

/** True when `fork` names the upstream repo, as `owner/name` or as a URL of it. */
export function isUpstream(fork: string, upstream: string): boolean {
  const norm = (x: string) =>
    x
      .trim()
      .toLowerCase()
      .replace(/\/+$/, "")
      .replace(/\.git$/, "")
      .replace(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?(?:www\.)?github\.com[/:]/, "");
  return norm(fork) === norm(upstream);
}

/** Force the fork's default branch to the pinned sha. The push goes to the fork only. */
export async function resetFork(
  run: Run,
  fork: string,
  sha: string,
  scratch: string,
  upstream: string,
): Promise<void> {
  const target = assertDisposable(scratch);
  if (isUpstream(fork, upstream)) throw new Error("refused: the fork is the upstream repository");
  const url = /^[\w.-]+\/[\w.-]+$/.test(fork) ? `https://github.com/${fork}.git` : fork;
  const head = await must(run, ["git", "ls-remote", "--symref", url, "HEAD"]);
  const m = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(head.stdout);
  if (m?.[1] === undefined) throw new Error("fork has no default branch");
  const branch = m[1];
  await guardRemote(run, target);
  await must(run, ["rm", "-rf", target]);
  await must(run, ["git", "clone", "--no-checkout", url, target]);
  await must(run, ["git", "-C", target, "cat-file", "-e", `${sha}^{commit}`]);
  await must(run, ["git", "-C", target, "push", "--force", url, `${sha}:refs/heads/${branch}`]);
  const after = await must(run, ["git", "ls-remote", url, `refs/heads/${branch}`]);
  if (!after.stdout.startsWith(sha)) throw new Error("fork reset did not take");
  await must(run, ["rm", "-rf", target]);
}

type Values = Record<string, string | boolean | undefined>;

function str(v: Values, k: string): string | undefined {
  const x = v[k];
  return typeof x === "string" && x !== "" ? x : undefined;
}

/** The card for this run: filed once; a retry of the same run id keeps its card. */
async function fileCard(
  deps: RunnerDeps,
  v: Values,
  fixture: string,
  runId: string,
  recordPath: string,
): Promise<string> {
  if (existsSync(recordPath)) {
    return Record_.parse(JSON.parse(readFileSync(recordPath, "utf8"))).card_id;
  }
  const project = str(v, "project");
  if (project === undefined) throw new Error("--project is needed to file the card");
  const card = await deps.cardFor(fixture, runId);
  const made = await deps
    .tracker(str(v, "connection"))
    .createCard({ title: card.title, description: card.body, project });
  if (!made.ok) throw new Error("could not file the card in Linear");
  return made.value.id;
}

function provenanceOf(v: Values, machine: string): Provenance {
  const binary = str(v, "binary");
  const installer = str(v, "installer");
  const plugin = str(v, "plugin");
  if (binary === undefined || installer === undefined || plugin === undefined) {
    throw new Error("--binary, --installer and --plugin are needed for a trial");
  }
  return collectProvenance({ binary, installer, plugin, machine });
}

async function trial(
  deps: RunnerDeps,
  v: Values,
  s: { machine: string; fixture: string; manifest: FixtureManifest; fork: string },
  runId: string,
  root: string,
  rrun: Run,
): Promise<string> {
  const provenance = provenanceOf(v, s.machine);
  const records = str(v, "records") ?? join(homedir(), ".devd-e2e", "trials");
  assertDisposableRecords(records);
  mkdirSync(records, { recursive: true });
  const recordPath = join(records, `${runId}.json`);
  const card_id = await fileCard(deps, v, s.fixture, runId, recordPath);
  // The record is on HQ before the prompt is sent.
  const rec = { run_id: runId, card_id, machine: s.machine, fixture: s.fixture, fork: s.fork };
  writeFileSync(recordPath, `${JSON.stringify({ ...rec, candidate: provenance }, null, 2)}\n`);

  const check = join(root, runId, "check.ts");
  const hidden = join(deps.fixturesDir, "..", "hidden", `${s.fixture}-run.check.ts`);
  const b64 = Buffer.from(readFileSync(hidden)).toString("base64");
  await must(rrun, ["sh", "-c", `echo ${b64} | base64 -d > ${shq(check)}`]);
  const reportPath = str(v, "report") ?? join(records, `${runId}.report.json`);
  const bundleDir = join(dirname(reportPath), `${runId}.bundle`);
  rmSync(bundleDir, { recursive: true, force: true });
  await runTrial(
    {
      collector: {
        card: card_id,
        machine: s.machine,
        bundleDir,
        readCard: (id) => deps.readCard(str(v, "connection"), id),
        storePath: async (t) => {
          const local = join(records, `${runId}.devd.db`);
          await deps.fetchStore(rrun, join(t.home, ".devd", "devd.db"), local);
          return local;
        },
      },
      manifest: { ...s.manifest, fork: s.fork },
      root,
      runId,
      prompt: readFileSync(str(v, "prompt") ?? "", "utf8"),
      limit_s: s.manifest.limit_s,
      check,
      provenance,
      reportPath,
    },
    rrun,
  );
  return reportPath;
}

async function execute(argv: string[], deps: RunnerDeps, out: (s: string) => void) {
  const v: Values = parseArgs({ args: argv, options: OPTIONS, allowPositionals: false }).values;
  const machine = str(v, "machine");
  const fixture = str(v, "fixture");
  if (machine === undefined || fixture === undefined || str(v, "prompt") === undefined) {
    out(USAGE);
    return 2;
  }
  const resetOnly = v["reset-only"] === true;
  if (!/^[\w-]+$/.test(fixture)) throw new Error("bad fixture name");
  const parsed = Manifest.parse(
    JSON.parse(readFileSync(join(deps.fixturesDir, `${fixture}.json`), "utf8")),
  );
  const manifest: FixtureManifest = parsed;
  const fork = str(v, "fork") ?? (deps.env.DEVD_E2E_FORK || undefined);
  if (fork === undefined) throw new Error("refused: no fork (give --fork or set DEVD_E2E_FORK)");
  if (!resetOnly && !/^[\w.-]+\/[\w.-]+$/.test(fork) && !/^https?:\/\//.test(fork)) {
    throw new Error("refused: a local fork path needs --reset-only");
  }
  const given = str(v, "run-id");
  if (given !== undefined && !UUID.test(given)) throw new Error("bad run id");
  const runId = given ?? deps.newId();
  const root = str(v, "root") ?? join(tmpdir(), "devd-e2e");
  const base = join(root, runId);
  const rrun = deps.remote(machine);

  const home = join(base, "home");
  await resetHome(rrun, home);
  const hrun = withHome(rrun, home);
  await resetFork(hrun, fork, manifest.sha, join(base, "fork-reset"), manifest.repo);
  if (resetOnly) {
    out(`reset ok run=${runId}`);
    return 0;
  }
  const reportPath = await trial(deps, v, { machine, fixture, manifest, fork }, runId, root, hrun);
  out(`report ${reportPath} run=${runId}`);
  return 0;
}

export async function runCli(
  argv: string[],
  deps: RunnerDeps,
  out: (s: string) => void,
): Promise<number> {
  try {
    return await execute(argv, deps, out);
  } catch (e) {
    out(e instanceof TypeError || e instanceof Error ? `fail: ${e.message}` : "fail");
    return 1;
  }
}

/** The trial record lives on HQ, outside the live devd home. */
function assertDisposableRecords(dir: string): void {
  const devd = join(process.env.HOME ?? homedir(), ".devd");
  if (dir === devd || dir.startsWith(`${devd}/`)) {
    throw new Error("refused: records dir is inside $HOME/.devd");
  }
}

function defaultDeps(): RunnerDeps {
  const here = import.meta.dir;
  const cfg = loadConfig(join(devdHome(process.env), "config.json"));
  return {
    env: process.env,
    remote: (machine) => {
      const ssh = cfg.ok ? cfg.value.machines?.[machine]?.ssh : undefined;
      if (ssh === undefined) throw new Error(`unknown machine or no ssh target: ${machine}`);
      return sshRun(ssh);
    },
    local: localRun,
    tracker: (name) => {
      if (!cfg.ok) throw new Error("devd config unreadable");
      const conns = cfg.value.connections ?? {};
      const key = name ?? Object.keys(conns)[0];
      const conn = key === undefined ? undefined : conns[key];
      if (key === undefined || conn === undefined) throw new Error("unknown connection");
      if (conn.kind !== "linear") throw new Error("the e2e run reads Linear connections only");
      const apiKey = process.env[conn.api_key_env];
      if (!apiKey) throw new Error(`missing env ${conn.api_key_env}`);
      return linearTrackerLogging()(key, conn, apiKey);
    },
    readCard: async (name, id) => {
      if (!cfg.ok) throw new Error("devd config unreadable");
      const conns = cfg.value.connections ?? {};
      const key = name ?? Object.keys(conns)[0];
      const conn = key === undefined ? undefined : conns[key];
      if (key === undefined || conn === undefined) throw new Error("unknown connection");
      if (conn.kind !== "linear") throw new Error("the e2e run reads Linear connections only");
      const apiKey = process.env[conn.api_key_env];
      if (!apiKey) throw new Error(`missing env ${conn.api_key_env}`);
      const tracker = linearTrackerLogging()(key, conn, apiKey);
      const card = await tracker.card(LinearId.parse(id));
      if (!card.ok) throw new Error("could not read the card from Linear");
      return { done: card.value.state.name === conn.states.done };
    },
    fetchStore: async (rrun, remotePath, localPath) => {
      const snap = `${remotePath}.snapshot`;
      const sql = `new (require("bun:sqlite").Database)(${JSON.stringify(remotePath)}, { readonly: true }).run("VACUUM INTO '" + ${JSON.stringify(snap)}.replaceAll("'", "''") + "'")`;
      await rrun(["rm", "-f", snap]);
      try {
        await must(rrun, ["bun", "-e", sql]);
        const got = await must(rrun, ["base64", snap]);
        writeFileSync(localPath, Buffer.from(got.stdout.replaceAll("\n", ""), "base64"));
      } finally {
        await rrun(["rm", "-f", snap]);
      }
    },
    newId: () => crypto.randomUUID(),
    fixturesDir: join(here, "fixtures"),
    cardFor: async (fixture, runId) => {
      const mod = CardModule.parse(await import(join(here, "cards", `${fixture}.ts`)));
      const fn = mod[`${fixture}Card`];
      if (typeof fn !== "function") throw new Error(`no card for fixture ${fixture}`);
      return z.object({ title: z.string(), body: z.string() }).parse(fn(runId));
    },
  };
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2), defaultDeps(), (s) => console.log(s)));
}
