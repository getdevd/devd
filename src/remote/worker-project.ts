import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/clock.ts";
import { RepoConfig } from "../core/config.ts";
import { acquireLock, describeLockError } from "../core/locks.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { Transport } from "./transport.ts";

const WORKER_CONFIG = "~/.devd/config.json";
const CALL_MS = 30_000;
/** The wait for another spawn's setup of the same machine: more than its slowest calls. */
const SETUP_LOCK_WAIT_MS = 10 * CALL_MS;
const ms = (req: WorkerProjectRequest): number => req.callMs ?? CALL_MS;

const KEY_NAME = /^[A-Z_][A-Z0-9_]*$/;

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Expands a leading `~/` with the worker's HOME, so no path is fixed on HQ. */
const EXPAND = `case $f in "~/"*) f=$HOME/\${f#"~/"};; esac`;

/** Prints the file, or nothing when it is absent. */
const READ_SCRIPT = `f=$1; ${EXPAND}; if [ -e "$f" ]; then cat "$f"; fi`;

/** Copies the old file to a new `<file>.bak-<epoch>.<random>` before the rename. */
const BACKUP_STEP = `if [ -e "$f" ]; then
  bak=$(mktemp "$f.bak-$(date +%s).XXXXXX") && cp -p "$f" "$bak" || { rm -f "\${tmp:?}"; exit 4; }
fi
`;

/**
 * Stdin: line 1 is the base64 of the bytes read earlier, line 2 the base64 of the new bytes.
 * Under a lock it writes a temp file and renames it over the config, but only when the file
 * still holds the bytes read earlier. Exit 3: the file changed, and nothing was written.
 * The lock file is always the one of the worker's home config, so no clone gets a lock file.
 */
const writeScript = (backup: boolean): string => `f=${WORKER_CONFIG}; ${EXPAND}; lock=$f.lock
f=$1; ${EXPAND}
IFS= read -r old; IFS= read -r new
mkdir -p "$(dirname "$f")" "$(dirname "$lock")" || exit 4
exec 9>>"$lock" || exit 4
flock 9 || exit 4
cur=""; if [ -e "$f" ]; then cur=$(base64 < "$f" | tr -d '\\n'); fi
[ "$cur" = "$old" ] || exit 3
tmp=$(mktemp "$f.XXXXXX") || exit 4
${backup ? BACKUP_STEP : ""}if printf '%s' "$new" | base64 -d > "$tmp" && chmod 600 "$tmp" && mv "$tmp" "$f"; then exit 0; fi
rm -f "$tmp"; exit 4`;

/** True when the path exists. */
const EXISTS_SCRIPT = `f=$1; ${EXPAND}; test -e "$f"`;

/** The argv that writes the worker config (a path with a leading `~/` is the worker's home). */
export function writeCommand(path: string = WORKER_CONFIG, backup = false): string[] {
  return ["sh", "-c", writeScript(backup), "sh", path];
}

/** The stdin of the write command. */
export function writeInput(oldBytes: string, newBytes: string): string {
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  return `${b64(oldBytes)}\n${b64(newBytes)}\n`;
}

export type WorkerProjectRequest = {
  readonly machine: string;
  readonly project: string;
  /** The named repository, when the project has several. */
  readonly repoKey?: string | undefined;
  /** The clone on the worker that HQ's machine list names. */
  readonly repoPath: string | null;
  /** The HQ config file as parsed JSON, so an unknown key cannot be lost or leaked by a schema. */
  readonly hq: unknown;
  /**
   * Reads HQ's repo config of the card's repo now: its bytes, or null when HQ has no file.
   * A throw refuses the spawn with its message.
   */
  readonly repoConfig?: (() => string | null) | undefined;
  /** The kit of the project: its name and HQ's bytes, read now; null when HQ has no file. */
  readonly kit?: { readonly name: string; readonly bytes: () => string | null } | undefined;
  /** True when another live session on the machine uses the clone at `repoPath`. */
  readonly cloneInUse?: boolean | undefined;
  /** The deadline of each call to the worker. Default 30 s. */
  readonly callMs?: number | undefined;
};

/** The parts of a connection that are not secret. An inline key value is never among them. */
function cleanConnection(c: unknown): Json | null {
  if (!isObject(c)) return null;
  const out: Json = {};
  for (const k of ["kind", "workspace", "team", "api_key_env", "states"]) {
    if (c[k] !== undefined) out[k] = c[k];
  }
  return out;
}

/** The project entry for a worker that has none: HQ's entry, with the worker's own clone path. */
function copiedProject(entry: Json, req: WorkerProjectRequest): Json | string {
  if (req.repoPath === null) return "repo path: the machine list names no clone for the project";
  const {
    repo: _repo,
    repos,
    verifier_staging: _verifierStaging,
    verifier_secrets: _verifierSecrets,
    ...rest
  } = entry;
  const out: Json = { ...rest, repo: req.repoPath };
  const named = req.repoKey !== undefined && isObject(repos) ? repos[req.repoKey] : undefined;
  if (req.repoKey !== undefined && isObject(named)) {
    out.repos = { [req.repoKey]: { ...named, path: req.repoPath } };
  }
  return out;
}

type Merged = { readonly config: Json; readonly changed: boolean } | { readonly missing: string };

/**
 * True when the worker's config already settles the key: a project names a repository `key`,
 * or a project of the name `key` has another checkout than `path` (the config check refuses
 * a key that names two checkouts).
 */
function namesRepo(projects: Json, key: string, path: string): boolean {
  return Object.entries(projects).some(
    ([name, p]) =>
      isObject(p) &&
      ((isObject(p.repos) && isObject(p.repos[key])) || (name === key && p.repo !== path)),
  );
}

/**
 * Adds the named repository of the request to the worker's own project entry, at the worker's
 * clone path, when the worker's config does not settle that key. A command on the worker then
 * finds every repo of a card of several repositories by its key.
 */
function addNamedRepo(config: Json, projects: Json, hqEntry: unknown, req: WorkerProjectRequest) {
  const mine = projects[req.project];
  const key = req.repoKey;
  if (!isObject(mine) || key === undefined || req.repoPath === null) return;
  const named = isObject(hqEntry) && isObject(hqEntry.repos) ? hqEntry.repos[key] : undefined;
  if (!isObject(named) || namesRepo(projects, key, req.repoPath)) return;
  const repos = {
    ...(isObject(mine.repos) ? mine.repos : {}),
    [key]: { ...named, path: req.repoPath },
  };
  config.projects = { ...projects, [req.project]: { ...mine, repos } };
}

/** Adds HQ's project entry when the worker has none, else the request's named repository. */
function mergeProject(config: Json, hq: Json, req: WorkerProjectRequest): string | null {
  const projects = isObject(config.projects) ? config.projects : {};
  const hqEntry = isObject(hq.projects) ? hq.projects[req.project] : undefined;
  if (isObject(projects[req.project])) {
    addNamedRepo(config, projects, hqEntry, req);
    return null;
  }
  if (!isObject(hqEntry)) return `project ${req.project}: HQ's config does not hold it`;
  const copy = copiedProject(hqEntry, req);
  if (typeof copy === "string") return copy;
  config.projects = { ...projects, [req.project]: copy };
  return null;
}

/** Adds HQ's connection (without any key value) when the project names one the worker lacks. */
function mergeConnection(config: Json, hq: Json, req: WorkerProjectRequest): string | null {
  const projects = isObject(config.projects) ? config.projects : {};
  const entry = projects[req.project];
  const name = isObject(entry) ? entry.connection : undefined;
  if (typeof name !== "string") return null;
  const have = isObject(config.connections) ? config.connections : {};
  if (isObject(have[name])) return null;
  const hqConn = isObject(hq.connections) ? cleanConnection(hq.connections[name]) : null;
  if (hqConn === null) return `connection ${name}: HQ's config does not hold it`;
  config.connections = { ...have, [name]: hqConn };
  return null;
}

/** The worker config with the card's project and connection added from HQ's, in memory. */
function merge(worker: Json, req: WorkerProjectRequest): Merged {
  const hq = isObject(req.hq) ? req.hq : {};
  const config: Json = { ...worker };
  const missing = mergeProject(config, hq, req) ?? mergeConnection(config, hq, req);
  if (missing !== null) return { missing };
  return { config, changed: JSON.stringify(config) !== JSON.stringify(worker) };
}

/** What the merged config still lacks, or null. This is the check after the copy. */
function lacks(config: Json, req: WorkerProjectRequest): string | null {
  const entry = isObject(config.projects) ? config.projects[req.project] : undefined;
  if (!isObject(entry)) return `project ${req.project}`;
  const name = entry.connection;
  if (typeof name === "string") {
    const conn = isObject(config.connections) ? config.connections[name] : undefined;
    if (!isObject(conn)) return `connection ${name}`;
    if (typeof conn.api_key_env !== "string" || !KEY_NAME.test(conn.api_key_env))
      return `connection ${name}: no key variable name`;
  }
  if (typeof entry.repo !== "string" || entry.repo === "") return "repo path";
  return null;
}

async function ok0(
  t: Transport,
  m: string,
  limit: number,
  argv: string[],
): Promise<Result<boolean, string>> {
  const res = await t.exec(m, argv, { timeoutMs: limit });
  return res.ok ? ok(res.value.exitCode === 0) : err(`${m}: ${res.error.kind}`);
}

/** Null when `path` is a clone on the worker, else what is wrong; read-only. */
async function checkClone(t: Transport, m: string, path: string, req: WorkerProjectRequest) {
  const there = await ok0(t, m, ms(req), ["sh", "-c", EXISTS_SCRIPT, "sh", path]);
  if (!there.ok) return there.error;
  if (!there.value) return `repo path ${path} does not exist on ${m}`;
  const clone = await ok0(t, m, ms(req), ["git", "-C", path, "rev-parse", "--git-dir"]);
  if (!clone.ok) return clone.error;
  return clone.value ? null : `repo path ${path} has no clone on ${m}`;
}

/** The clone the project's entry names, read-only on the worker. */
async function checkRepo(t: Transport, m: string, entry: Json, req: WorkerProjectRequest) {
  const named =
    req.repoKey !== undefined && isObject(entry.repos) ? entry.repos[req.repoKey] : undefined;
  const path = isObject(named) && typeof named.path === "string" ? named.path : entry.repo;
  if (typeof path !== "string") return "repo path";
  return checkClone(t, m, path, req);
}

/** The program the project's setup command runs, found through a non-interactive shell. */
async function checkSetupTool(t: Transport, m: string, entry: Json, req: WorkerProjectRequest) {
  const prog = Array.isArray(entry.setup) ? entry.setup[0] : undefined;
  if (typeof prog !== "string" || prog === "" || prog.includes("/")) return null;
  const found = await ok0(t, m, ms(req), ["sh", "-c", 'command -v -- "$1"', "sh", prog]);
  if (!found.ok) return found.error;
  return found.value ? null : `tool ${prog} is not on the non-interactive PATH of ${m}`;
}

/**
 * The repo path, setup tool and connection name on the worker; read-only, so a refusal writes
 * nothing. The worker needs no key: an Engineer there is keyless and no worker process reads one.
 */
async function checkWorker(
  t: Transport,
  m: string,
  config: Json,
  req: WorkerProjectRequest,
): Promise<string | null> {
  const projects = isObject(config.projects) ? config.projects : {};
  const entry = projects[req.project];
  if (!isObject(entry)) return `project ${req.project}`;
  const repo = await checkRepo(t, m, entry, req);
  if (repo !== null) return repo;
  const tool = await checkSetupTool(t, m, entry, req);
  if (tool !== null) return tool;
  const name = entry.connection;
  if (typeof name !== "string") return null;
  const conn = isObject(config.connections) ? config.connections[name] : undefined;
  const key = isObject(conn) ? conn.api_key_env : undefined;
  return typeof key === "string" ? null : `connection ${name}`;
}

export async function readWorker(
  t: Transport,
  m: string,
  limit: number,
): Promise<Result<{ text: string; json: Json }, string>> {
  const res = await t.exec(m, ["sh", "-c", READ_SCRIPT, "sh", WORKER_CONFIG], {
    timeoutMs: limit,
  });
  if (!res.ok) return err(`cannot read ${m}'s config: ${res.error.kind}`);
  if (res.value.exitCode !== 0) return err(`cannot read ${m}'s config: exit ${res.value.exitCode}`);
  const text = res.value.stdout;
  if (text.trim() === "") return ok({ text, json: {} });
  try {
    const parsed: unknown = JSON.parse(text);
    if (isObject(parsed)) return ok({ text, json: parsed });
  } catch {
    // Reported below.
  }
  return err(`${m}'s config is not a JSON object`);
}

type Round =
  | { readonly kind: "done" }
  | { readonly kind: "race" }
  | { readonly kind: "fail"; readonly why: string };

async function round(t: Transport, req: WorkerProjectRequest): Promise<Round> {
  const m = req.machine;
  const read = await readWorker(t, m, ms(req));
  if (!read.ok) return { kind: "fail", why: read.error };
  const merged = merge(read.value.json, req);
  if ("missing" in merged) return { kind: "fail", why: merged.missing };
  const missing = lacks(merged.config, req);
  if (missing !== null) return { kind: "fail", why: missing };
  const bad = await checkWorker(t, m, merged.config, req);
  if (bad !== null) return { kind: "fail", why: bad };
  if (!merged.changed) return { kind: "done" };
  const next = `${JSON.stringify(merged.config, null, 2)}\n`;
  const wrote = await t.exec(m, writeCommand(), {
    timeoutMs: ms(req),
    stdin: writeInput(read.value.text, next),
  });
  if (!wrote.ok) return { kind: "fail", why: `cannot write ${m}'s config: ${wrote.error.kind}` };
  if (wrote.value.exitCode === 0) return { kind: "done" };
  if (wrote.value.exitCode === 3) return { kind: "race" };
  return { kind: "fail", why: `cannot write ${m}'s config: exit ${wrote.value.exitCode}` };
}

/** True when the text is a repo config that HQ's devd accepts. */
function validRepoConfig(text: string): boolean {
  try {
    return RepoConfig.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
}

/** The compare-and-rename write of HQ's repo config; the old file is kept as a backup. */
async function writeRepoConfig(
  t: Transport,
  req: WorkerProjectRequest,
  file: string,
  worker: string,
  hq: string,
): Promise<Round> {
  const m = req.machine;
  const wrote = await t.exec(m, writeCommand(file, true), {
    timeoutMs: ms(req),
    stdin: writeInput(worker, hq),
  });
  const fix = `fix: make ${file} on ${m} writable, or copy HQ's .devd/config.json of this repo to it, then spawn again`;
  if (!wrote.ok)
    return { kind: "fail", why: `cannot write ${file} on ${m}: ${wrote.error.kind}; ${fix}` };
  if (wrote.value.exitCode === 0) return { kind: "done" };
  if (wrote.value.exitCode === 3) return { kind: "race" };
  return {
    kind: "fail",
    why: `cannot write ${file} on ${m}: exit ${wrote.value.exitCode}; ${fix}`,
  };
}

/**
 * One round of the repo config copy. HQ's file is read after the worker's, and the write
 * lands only on the bytes read here, so it never replaces bytes newer than its own HQ read.
 * A valid file stays while another live session uses the clone: a card worktree reads it.
 */
async function repoConfigRound(t: Transport, req: WorkerProjectRequest): Promise<Round> {
  const m = req.machine;
  if (req.repoPath === null || req.repoConfig === undefined) return { kind: "done" };
  const file = `${req.repoPath}/.devd/config.json`;
  const bad = await checkClone(t, m, req.repoPath, req);
  if (bad !== null) return { kind: "fail", why: bad };
  const read = await t.exec(m, ["sh", "-c", READ_SCRIPT, "sh", file], { timeoutMs: ms(req) });
  if (!read.ok) return { kind: "fail", why: `cannot read ${file} on ${m}: ${read.error.kind}` };
  if (read.value.exitCode !== 0)
    return { kind: "fail", why: `cannot read ${file} on ${m}: exit ${read.value.exitCode}` };
  const worker = read.value.stdout;
  let hq: string | null;
  try {
    hq = req.repoConfig();
  } catch (e) {
    return { kind: "fail", why: e instanceof Error ? e.message : String(e) };
  }
  if (hq === null) return { kind: "done" };
  if (hq === worker) return { kind: "done" };
  if (req.cloneInUse === true && validRepoConfig(worker)) return { kind: "done" };
  return writeRepoConfig(t, req, file, worker, hq);
}

/** One round of the kit copy to `~/.devd/kits/<name>.json` of the worker; the same write rule as the repo config. */
async function kitRound(t: Transport, req: WorkerProjectRequest): Promise<Round> {
  const m = req.machine;
  if (req.kit === undefined) return { kind: "done" };
  const hq = req.kit.bytes();
  if (hq === null) return { kind: "done" };
  const file = `~/.devd/kits/${req.kit.name}.json`;
  const read = await t.exec(m, ["sh", "-c", READ_SCRIPT, "sh", file], { timeoutMs: ms(req) });
  if (!read.ok || read.value.exitCode !== 0)
    return { kind: "fail", why: `cannot read the kit ${req.kit.name} on ${m}` };
  if (read.value.stdout === hq) return { kind: "done" };
  const wrote = await t.exec(m, writeCommand(file), {
    timeoutMs: ms(req),
    stdin: writeInput(read.value.stdout, hq),
  });
  if (!wrote.ok) return { kind: "fail", why: `cannot write the kit ${req.kit.name} on ${m}` };
  if (wrote.value.exitCode === 0) return { kind: "done" };
  if (wrote.value.exitCode === 3) return { kind: "race" };
  return {
    kind: "fail",
    why: `cannot write the kit ${req.kit.name} on ${m}: exit ${wrote.value.exitCode}`,
  };
}

/** Runs a step up to twice: a second time when the worker's file changed under the first. */
async function settled(
  req: WorkerProjectRequest,
  step: () => Promise<Round>,
): Promise<Result<void, string>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await step();
    if (r.kind === "done") return ok(undefined);
    if (r.kind === "fail")
      return err(`${req.machine} is not set up for project ${req.project}: ${r.why}`);
  }
  return err(
    `${req.machine}'s config changed twice while devd repaired it (race); nothing was launched`,
  );
}

/**
 * Makes sure the worker's config holds the card's project and its connection, copying them
 * from HQ's config when they are missing. Every check runs on the merged config in memory
 * and on the worker read-only; the one write is a compare-and-rename. It never copies a
 * repo path from HQ and never copies a key value. The worker needs no tracker key: an
 * Engineer there is keyless. The error names the missing part.
 * It then copies HQ's repo config to the clone the start uses, when the two differ.
 * With `at`, the whole setup holds HQ's lock of that machine, so each setup reads HQ's
 * files after the setup before it wrote: an older reading never replaces a newer one.
 */
export async function ensureWorkerProject(
  t: Transport,
  req: WorkerProjectRequest,
  at?: { readonly lockDir: string; readonly clock: Clock },
): Promise<Result<void, string>> {
  const setup = async (): Promise<Result<void, string>> => {
    const home = await settled(req, () => round(t, req));
    if (!home.ok) return home;
    const repo = await settled(req, () => repoConfigRound(t, req));
    if (!repo.ok) return repo;
    return settled(req, () => kitRound(t, req));
  };
  if (at === undefined) return setup();
  mkdirSync(at.lockDir, { recursive: true });
  const lock = await acquireLock(
    join(at.lockDir, `worker-setup-${encodeURIComponent(req.machine)}.lock`),
    { timeoutMs: SETUP_LOCK_WAIT_MS, pollMs: 200 },
    { clock: at.clock },
  );
  if (!lock.ok)
    return err(
      `${req.machine} is not set up for project ${req.project}: ${describeLockError(lock.error)}`,
    );
  try {
    return await setup();
  } finally {
    lock.value.release();
  }
}
