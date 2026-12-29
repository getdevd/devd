import { accessSync, constants, realpathSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { Clock } from "./clock.ts";
import { loadConfig } from "./config.ts";
import { devdTemp, pidOwner } from "./devd-temp.ts";
import { selectRepository } from "./repositories.ts";
import { killGroup } from "./run.ts";

const PATH = "/usr/local/bin:/usr/bin:/bin";
const CAP = 65536;
/** After a timeout kill, how long a pipe held open by an escaped process may stay open. */
const DRAIN_MS = 1000;
const rejected = new Set([
  "sh",
  "bash",
  "dash",
  "zsh",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "env",
  "busybox",
  "xargs",
]);

type Command = { readonly argv: readonly string[]; readonly timeout_ms: number };
type Child = {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly signalCode: string | number | null;
};
export type ExecutorDeps = {
  readonly repoKey?: string | undefined;
  readonly clock: Clock;
  readonly remainingMs?: () => number;
  readonly spawn?: (
    argv: readonly string[],
    options: { cwd: string; env: Record<string, string> },
  ) => Child;
  readonly kill?: (pid: number) => void;
  /** Test observation of retained output after each read. */
  readonly onRetained?: (output: readonly { readonly bytes: Uint8Array }[]) => void;
};
type CommandResult = {
  readonly argv: readonly string[];
  readonly success: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly output: readonly { readonly stream: "stdout" | "stderr"; readonly bytes: Uint8Array }[];
  readonly truncated: boolean;
  readonly drainAbandoned: boolean;
  readonly error: string | null;
};
export type ExecutorResult =
  | { readonly ok: true; readonly results: readonly CommandResult[] }
  | { readonly ok: false; readonly error: string; readonly results?: readonly CommandResult[] };

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function executable(name: string, root: string): string {
  if (rejected.has(basename(name))) throw new Error("rejected launcher");
  if (!isAbsolute(name) && (name.includes("/") || name === "." || name === ".."))
    throw new Error("invalid executable");
  const candidates = isAbsolute(name) ? [name] : PATH.split(":").map((p) => join(p, name));
  for (const candidate of candidates) {
    let path: string;
    try {
      path = realpathSync(candidate);
      accessSync(path, constants.X_OK);
    } catch {
      continue;
    }
    if (rejected.has(basename(path))) throw new Error("rejected launcher");
    if (inside(root, path)) throw new Error("executable inside checkout");
    return path;
  }
  throw new Error("executable not found");
}

function authorized(
  managerHome: string,
  project: string,
  checkout: string,
  repoKey?: string,
): { root: string; commands: readonly Command[] } {
  const root = realpathSync(checkout);
  if (!isAbsolute(checkout) || checkout !== root) throw new Error("checkout must be canonical");
  const home = realpathSync(managerHome);
  const configPath = realpathSync(join(home, "config.json"));
  if (inside(root, home) || inside(root, configPath) || !inside(home, configPath))
    throw new Error("untrusted manager config location");
  const config = loadConfig(configPath);
  if (!config.ok) {
    const prefix = `projects.${project}.verification_commands`;
    const problems = config.error.kind === "invalid" ? config.error.problems : [];
    if (
      problems.some(
        (p) => p.key === prefix && p.message === "Too big: expected array to have <=5 items",
      )
    )
      throw new Error("invalid manager config: too many commands");
    if (
      problems.some(
        (p) =>
          p.key.startsWith(`${prefix}.`) &&
          /^\d+\.timeout_ms$/.test(p.key.slice(prefix.length + 1)),
      )
    )
      throw new Error("invalid manager config: invalid command duration");
    throw new Error("invalid manager config");
  }
  const configured = config.value.projects?.[project];
  if (configured === undefined) throw new Error("project not configured");
  const selected = selectRepository(config.value, project, repoKey);
  if (!selected.ok) throw new Error(selected.error);
  const commands = Object.freeze(
    (selected.value.commands ?? []).map((c) =>
      Object.freeze({
        argv: Object.freeze([executable(c.argv[0] ?? "", root), ...c.argv.slice(1)]),
        timeout_ms: c.timeout_ms,
      }),
    ),
  );
  return Object.freeze({ root, commands });
}

/** `managerHome` is supplied by the coordinator, never by repository or model text. */
export async function executeManagerCommands(
  managerHome: string,
  project: string,
  checkout: string,
  deps: ExecutorDeps,
): Promise<ExecutorResult> {
  let authorization: ReturnType<typeof authorized>;
  try {
    authorization = authorized(managerHome, project, checkout, deps.repoKey);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const { root, commands } = authorization;
  const results: CommandResult[] = [];
  for (const command of commands) {
    const remaining = deps.remainingMs?.();
    if (remaining !== undefined && remaining <= DRAIN_MS) break;
    const timeout =
      remaining === undefined
        ? command.timeout_ms
        : Math.min(command.timeout_ms, remaining - DRAIN_MS);
    const result = await executeOne(command.argv, root, timeout, deps);
    if (result.error !== null) return { ok: false, error: result.error, results };
    results.push(result);
  }
  return { ok: true, results };
}

async function executeOne(
  argv: readonly string[],
  root: string,
  timeoutMs: number,
  deps: ExecutorDeps,
): Promise<CommandResult> {
  const home = devdTemp("command", pidOwner());
  try {
    let child: Child;
    try {
      const env = { PATH, LANG: "C", TZ: "UTC", HOME: home };
      child =
        deps.spawn === undefined
          ? Bun.spawn([...argv], {
              cwd: root,
              env,
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
              detached: true,
            })
          : deps.spawn(argv, { cwd: root, env });
    } catch (e) {
      return {
        argv,
        success: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        output: [],
        truncated: false,
        drainAbandoned: false,
        error: `spawn failed: ${String(e)}`,
      };
    }
    let timedOut = false;
    const kill = deps.kill ?? killGroup;
    const stdout = child.stdout.getReader();
    const stderr = child.stderr.getReader();
    const readers = [stdout, stderr];
    let abandon = () => {};
    const abandoned = new Promise<void>((resolve) => {
      abandon = resolve;
    });
    let cancelDrain = () => {};
    const cancel = deps.clock.timer(timeoutMs, () => {
      timedOut = true;
      kill(child.pid);
      cancelDrain = deps.clock.timer(DRAIN_MS, abandon);
    });
    const output: { stream: "stdout" | "stderr"; bytes: Uint8Array }[] = [];
    let kept = 0;
    let truncated = false;
    let drainAbandoned = false;
    const read = async (reader: typeof stdout, tag: "stdout" | "stderr") => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        const count = Math.min(value.byteLength, CAP - kept);
        if (count < value.byteLength) truncated = true;
        if (count > 0) {
          output.push({ stream: tag, bytes: value.slice(0, count) });
          kept += count;
        }
        deps.onRetained?.(output);
      }
    };
    const tasks = [read(stdout, "stdout"), read(stderr, "stderr"), child.exited];
    let error: string | null = null;
    try {
      const finished = Promise.all(tasks).then(() => true);
      finished.catch(() => {});
      if (!(await Promise.race([finished, abandoned.then(() => false)]))) {
        // A descendant outside the group still holds a pipe: stop reading and report the timeout.
        drainAbandoned = true;
        for (const reader of readers) reader.cancel().catch(() => {});
        kill(child.pid);
      }
    } catch (e) {
      error = `capture failed: ${String(e)}`;
      kill(child.pid);
      for (const reader of readers) reader.cancel().catch(() => {});
    } finally {
      cancel();
      cancelDrain();
      if (timedOut) kill(child.pid);
    }
    return {
      argv,
      success: !timedOut && error === null && child.exitCode === 0 && child.signalCode === null,
      exitCode: child.exitCode,
      signal: child.signalCode === null ? null : String(child.signalCode),
      timedOut,
      output,
      truncated,
      drainAbandoned,
      error,
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
