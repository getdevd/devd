import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { devdHome, loadConfig } from "../core/config.ts";
import { JsonlFileLogger, type Logger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { type RunOutput, run, runToEnd } from "../core/run.ts";
import { Store } from "../core/store.ts";
import type { TransportError } from "../remote/transport.ts";
import { CODEX_PUBLICATION_TIMEOUT_MS } from "../remote/worker.ts";
import { type ReconcileInput, reconcileCodexPrivate } from "../sessions/codex/reconcile.ts";
import { localRelayCall } from "../sessions/codex/relay-client.ts";
import type { LocalRelayRequest } from "../sessions/codex/relay-request.ts";
import { withLocalRelayMailbox } from "../sessions/codex/relay-worker.ts";
import { readCodexStagingRecord } from "../sessions/codex/staging-record.ts";
import { isRelayCommand, namesFolder } from "../sessions/relay-commands.ts";
import {
  CODEX_ENGINEER_VARIABLE,
  CODEX_VERIFIER_VARIABLE,
  RELAY_DIRECTORY_VARIABLE,
} from "../sessions/runner.ts";
import { hashSessionSecret, SESSION_SECRET_VARIABLE } from "../sessions/secret.ts";
import { srtConfinedRun } from "../sessions/srt.ts";
import { type CliDeps, EXIT_FAIL, EXIT_USAGE } from "./deps.ts";
import { selfCommand } from "./verify-detach.ts";

const USAGE = "usage: devd relay [--path-prefix <dir>] -- <program> [args...]\n";
/** A sanity bound for a runaway child; a devd command prints far less. */
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
/** The gates run long; any other command of the list answers in minutes. */
const LONG_COMMANDS: ReadonlySet<string> = new Set(["verify", "review", "ship"]);
const SHORT_MS = 10 * 60_000;
/** Markers of the session's own side: the trusted child must not see them. */
const SESSION_SIDE: readonly string[] = [
  RELAY_DIRECTORY_VARIABLE,
  CODEX_ENGINEER_VARIABLE,
  CODEX_VERIFIER_VARIABLE,
  "DEVD_CODEX_RELAY_DIRECTORY",
];

type Reply = Result<RunOutput, TransportError>;

/** What a test replaces: the words that start devd, and the program the relay wraps. */
export type RelaySeams = {
  readonly command?: readonly string[];
  readonly program?: (mailbox: string, signal: AbortSignal) => Promise<number>;
  /** The step that brings the private git folder and the worktree to one commit. */
  readonly reconcile?: (input: ReconcileInput) => Promise<Result<string, string>>;
};

/** The gate commands, whose start and end find the private git folder and the worktree equal. */
function publishes(args: readonly string[]): boolean {
  return (
    ["verify", "review", "ship"].includes(args[0] ?? "") ||
    (args[0] === "proof" && args[1] === "record")
  );
}

/** The answer of a command that did not run, or ran and left the two folders apart. */
function stepFailed(why: string, ran: RunOutput | null): Reply {
  const note = `devd: the private git folder and the worktree are not on one commit: ${why}\n`;
  return ok({
    pid: ran?.pid ?? 0,
    exitCode: EXIT_FAIL,
    signal: null,
    timedOut: false,
    stdout: ran?.stdout ?? "",
    stderr: `${ran?.stderr ?? ""}${note}`,
    truncated: ran?.truncated ?? false,
    durationMs: ran?.durationMs ?? 0,
  });
}

/** What the `.git` of the worktree root was: a changed value at a later request refuses it. */
async function gitMark(root: string): Promise<string> {
  const path = join(root, ".git");
  try {
    const status = await lstat(path);
    const kind = status.isDirectory() ? "dir" : status.isFile() ? "file" : "other";
    // A folder changes by its own use, so only its identity counts; a file counts by content.
    const text = kind === "file" ? await readFile(path, "utf8") : "";
    return JSON.stringify([kind, status.dev, status.ino, text]);
  } catch {
    return "absent";
  }
}

/** The real folder of a request, or the reason it is refused: it must be the worktree or inside it. */
async function folderOf(
  root: string,
  mark: string,
  cwd: string,
): Promise<{ readonly real: string } | { readonly why: string }> {
  const real = await realpath(cwd).catch(() => null);
  if (real === null) return { why: "the working directory does not exist" };
  const inside = relative(root, real);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    return { why: "the working directory is outside the worktree" };
  if (inside.split(sep).includes(".git"))
    return { why: "the working directory is inside a .git folder" };
  // Git reads the `.git` of the nearest folder that has one, so a folder below the root
  // that has its own (or lies under one) would make git read a config the session wrote.
  for (let dir = real; dir !== root && dir !== dirname(dir); dir = dirname(dir))
    if ((await lstat(join(dir, ".git")).catch(() => null)) !== null)
      return { why: "the working directory has its own .git" };
  if ((await gitMark(root)) !== mark) return { why: "the .git of the worktree changed" };
  return { real };
}

/**
 * The git folder that the root `.git` file names, as a real path, or why there is none for
 * the child. A `.git` that is a folder, or a file whose target lies inside the worktree,
 * is data that the session can replace by path, so no child may read it.
 */
async function gitDirOf(
  root: string,
): Promise<{ readonly dir: string } | { readonly why: string }> {
  const path = join(root, ".git");
  const status = await lstat(path).catch(() => null);
  if (status === null || !status.isFile())
    return { why: "the .git of the worktree is not a file that names a git folder" };
  const first = (await readFile(path, "utf8")).split("\n")[0] ?? "";
  const target = /^gitdir:\s*(.+)$/.exec(first)?.[1];
  const dir =
    target === undefined ? null : await realpath(resolve(root, target.trim())).catch(() => null);
  if (dir === null) return { why: "the .git of the worktree names no git folder" };
  const inside = relative(root, dir);
  if (inside === "" || !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)))
    return { why: "the git folder of the worktree lies inside the worktree" };
  return { dir };
}

const refused = (detail: string): Reply => err({ kind: "invalid-request", detail });

/** The environment of the trusted child: the relay's own, with the session's relay markers dropped. */
function childEnv(env: CliDeps["env"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined) out[name] = value;
  for (const name of SESSION_SIDE) delete out[name];
  for (const name of [
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ])
    delete out[name];
  // Git in the child must not take a bare repository that the session put in the worktree.
  const count = Number.parseInt(out.GIT_CONFIG_COUNT ?? "0", 10);
  const at = Number.isInteger(count) && count > 0 ? count : 0;
  out.GIT_CONFIG_COUNT = String(at + 1);
  out[`GIT_CONFIG_KEY_${at}`] = "safe.bareRepository";
  out[`GIT_CONFIG_VALUE_${at}`] = "explicit";
  return out;
}

/** `--path-prefix <dir>` and the program words, or null for a line that does not fit the usage. */
function parseArgs(args: readonly string[]) {
  const split = args.indexOf("--");
  const own = split === -1 ? args : args.slice(0, split);
  const program = split === -1 ? [] : args.slice(split + 1);
  const prefixed = own.length === 2 && own[0] === "--path-prefix";
  if (program.length === 0 || (own.length !== 0 && !prefixed)) return null;
  return { prefix: prefixed ? own[1] : undefined, program };
}

/** Why a request is refused, or the real folder it runs in. */
async function checked(
  request: LocalRelayRequest,
  root: string,
  mark: string,
): Promise<{ readonly real: string } | { readonly why: string }> {
  if (!isRelayCommand(request.args))
    return { why: `devd ${request.args[0] ?? ""} is not a command the relay runs` };
  if (namesFolder(request.args)) return { why: "the relay refuses --repo and --cwd" };
  return folderOf(root, mark, request.cwd);
}

/** The answer to one request: the filter first, then the trusted child. */
function serveOf(
  root: string,
  mark: string,
  child: {
    readonly command: readonly string[];
    readonly env: Record<string, string>;
    readonly deps: CliDeps;
    /** The git folder to bind the child to, or why there is none. */
    readonly git: { readonly dir: string; readonly tree: string } | string;
    readonly logPath: string;
    readonly signal: AbortSignal;
    /** The reconcile step of this session. */
    readonly reconcile: (logger: Logger) => Promise<Result<string, string>>;
  },
) {
  const logger = new JsonlFileLogger(child.logPath, child.deps.clock, { warnOnce: true });
  const serve = async (
    request: LocalRelayRequest,
    git: { readonly dir: string; readonly tree: string },
    real: string,
  ): Promise<Reply> => {
    const done = await (child.deps.exec ?? run)(
      {
        cmd: child.command[0] ?? "devd",
        args: [...child.command.slice(1), ...request.args],
        purpose: "run a devd command for a sandboxed session",
        verb: request.args[0] ?? "",
        cwd: real,
        env: { ...child.env, GIT_DIR: git.dir, GIT_WORK_TREE: git.tree },
        timeoutMs: request.timeoutMs,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
      },
      { clock: child.deps.clock, logger, signal: child.signal },
    );
    if (done.ok) return ok(done.value);
    return done.error.kind === "spawn-failed"
      ? err(done.error)
      : refused("the relay could not start the command");
  };
  return async (request: LocalRelayRequest): Promise<Reply> => {
    if (typeof child.git === "string") return refused(child.git);
    const folder = await checked(request, root, mark);
    if ("why" in folder) return refused(folder.why);
    if (!publishes(request.args)) return serve(request, child.git, folder.real);
    // A command that cannot run is refused before it runs; a gate that ran leaves both folders equal.
    const before = await child.reconcile(logger);
    if (!before.ok) return stepFailed(before.error, null);
    const reply = await serve(request, child.git, folder.real);
    if (!reply.ok) return reply;
    const after = await child.reconcile(logger);
    return after.ok ? reply : stepFailed(after.error, reply.value);
  };
}

/** True while the session is this running ordinary Engineer attempt. */
function currentSession(store: Store, id: string, cwd: string, attempt: string): boolean {
  const row = store.getSession(id);
  return (
    row?.status === "running" &&
    row.cwd === cwd &&
    row.role === "engineer" &&
    row.verifier !== true &&
    row.tester !== true &&
    store.sessionSecretHash(id) === attempt
  );
}

/** The config, the private git folder and the open store of the session; null when one is not usable. */
async function openState(home: string, id: string, deps: CliDeps) {
  const config = loadConfig(join(home, "config.json"));
  const staging = await readCodexStagingRecord(join(home, "locks"), id, deps.cwd);
  if (!config.ok || !staging.ok || staging.value === null) return null;
  const store = Store.openIn(home, config.value, deps.clock);
  return store.ok
    ? { config: config.value, staging: staging.value.directory, store: store.value }
    : null;
}

/**
 * `devd relay [--path-prefix <dir>] -- <program> <args>`: runs the program attached to the
 * terminal and serves its mailbox. A request there is a devd command of the list in
 * `relay-commands.ts`. The relay runs it outside the program's sandbox, as the same session,
 * and gives the exit code and the output back unchanged.
 */
export async function relayCommand(
  args: readonly string[],
  deps: CliDeps,
  seams: RelaySeams = {},
): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed === null) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const path =
    parsed.prefix === undefined ? deps.env.PATH : `${parsed.prefix}:${deps.env.PATH ?? ""}`;
  const programEnv = (mailbox?: string) => ({
    ...deps.env,
    ...(path === undefined ? {} : { PATH: path }),
    ...(mailbox === undefined ? {} : { [RELAY_DIRECTORY_VARIABLE]: mailbox }),
  });
  const id = deps.env.DEVD_SESSION_ID;
  const secret = deps.env[SESSION_SECRET_VARIABLE];
  if (!id || !secret) {
    deps.err("devd relay: no session identity, so the program starts without a relay\n");
    return runToEnd(parsed.program, { cwd: deps.cwd, attached: true, env: programEnv() });
  }
  const home = devdHome(deps.env);
  const opened = await openState(home, id, deps);
  if (opened === null) {
    deps.err("devd relay: the config, the private git folder or the store is not usable\n");
    return EXIT_FAIL;
  }
  const { config, staging, store } = opened;
  const attempt = hashSessionSecret(secret);
  const ended = new AbortController();
  const launchProgram = (mailbox: string, signal: AbortSignal) =>
    runToEnd(parsed.program, { cwd: deps.cwd, attached: true, env: programEnv(mailbox), signal });
  try {
    const root = await realpath(deps.cwd);
    const gitDir = await gitDirOf(root);
    return await withLocalRelayMailbox(
      staging,
      serveOf(root, await gitMark(root), {
        command: seams.command ?? selfCommand(),
        git: "dir" in gitDir ? { dir: gitDir.dir, tree: root } : gitDir.why,
        env: childEnv(deps.env),
        deps,
        logPath: config.log_path ?? join(home, "devd.log"),
        signal: ended.signal,
        reconcile: (logger) =>
          (seams.reconcile ?? reconcileCodexPrivate)({
            lockDir: join(home, "locks"),
            sessionId: id,
            worktree: deps.cwd,
            sandboxed: srtConfinedRun({
              srt: Bun.which("srt", { PATH: path ?? "" }) ?? "srt",
              writable: [staging],
              settingsDir: join(home, "locks", "srt-confined"),
            }),
            deps: { clock: deps.clock, logger },
            env: deps.env,
          }),
      }),
      () => currentSession(store, id, deps.cwd, attempt),
      deps.clock,
      (mailbox, signal) =>
        (seams.program ?? launchProgram)(mailbox, signal).finally(() => ended.abort()),
    );
  } catch (e) {
    deps.err(`devd relay: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_FAIL;
  } finally {
    ended.abort();
    store.close();
  }
}

/** True when `argv` goes to the relay of this caller. */
export function relays(argv: readonly string[], deps: Pick<CliDeps, "env">): boolean {
  return Boolean(deps.env[RELAY_DIRECTORY_VARIABLE]) && isRelayCommand(argv);
}

/**
 * The client side. With `DEVD_RELAY_DIRECTORY` set, a command of the relay list goes to the
 * relay with the working directory of the caller, and its exit code is the result. Any other
 * command, and a caller without the variable, give null: the command runs here as before.
 */
export async function relayThrough(
  argv: readonly string[],
  deps: Pick<CliDeps, "env" | "cwd" | "clock" | "out" | "err">,
): Promise<number | null> {
  const mailbox = deps.env[RELAY_DIRECTORY_VARIABLE];
  if (!mailbox || !isRelayCommand(argv)) return null;
  const reply = await localRelayCall(
    mailbox,
    deps.clock,
  )({
    args: [...argv],
    cwd: deps.cwd,
    timeoutMs: LONG_COMMANDS.has(argv[0] ?? "") ? CODEX_PUBLICATION_TIMEOUT_MS : SHORT_MS,
  });
  if (!reply.ok) {
    deps.err(`devd: the relay did not run the command: ${describeRelayError(reply.error)}\n`);
    return EXIT_FAIL;
  }
  if (reply.value.stdout !== "") deps.out(reply.value.stdout);
  if (reply.value.stderr !== "") deps.err(reply.value.stderr);
  if (reply.value.truncated)
    deps.err("devd: the relay cut the output of the command at its bound\n");
  return reply.value.exitCode ?? (reply.value.timedOut ? 124 : EXIT_FAIL);
}

function describeRelayError(e: TransportError): string {
  switch (e.kind) {
    case "timeout":
      return `no answer in ${e.timeoutMs} ms`;
    case "unknown-machine":
      return `unknown machine ${e.machine}`;
    case "spawn-failed":
      return `cannot start ${e.executable}: ${e.detail}`;
    default:
      return e.detail;
  }
}
