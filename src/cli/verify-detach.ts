import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Logger } from "../core/log.ts";
import { run } from "../core/run.ts";
import { type CliDeps, EXIT_FAIL } from "./deps.ts";
import { projectCallerId } from "./session-project.ts";

/** The variable that marks the inner run of a detached verify. */
export const DETACHED_VARIABLE = "DEVD_VERIFY_DETACHED";
/** The variable that names the log file of a detached verify. */
export const LOG_VARIABLE = "DEVD_VERIFY_LOG";

const SESSION_VARIABLE = "DEVD_SESSION_ID";
const HANDOFF_SESSION = "DEVD_HANDOFF_SESSION_ID";

const POLL_MS = 200;
/** The unit is checked once in this many polls: about each second. */
const ACTIVE_CHECK_POLLS = 5;
const SYSTEMD_TIMEOUT_MS = 30_000;

/** The card id with each character outside `[A-Za-z0-9_.-]` replaced by `_`: safe in a unit name. */
export function safeUnitCard(card: string): string {
  return card.replace(/[^A-Za-z0-9_.-]/g, "_");
}

/** The tool that starts a unit. */
export const UNIT_TOOL = "systemd-run";

/** True when this call is a gate command inside a Linux session that is not yet detached. */
export function shouldDetach(deps: Pick<CliDeps, "env" | "platform">): boolean {
  return (
    (deps.platform ?? process.platform) === "linux" &&
    (deps.env.DEVD_SESSION_ID ?? "") !== "" &&
    (deps.env[DETACHED_VARIABLE] ?? "") === ""
  );
}

/** The command that starts this devd again: the binary, plus the script when run from source. */
export function selfCommand(): string[] {
  const source = process.argv[1]?.endsWith(".ts") === true;
  return [process.execPath, ...(source ? [resolve(process.argv[1] ?? "src/cli/main.ts")] : [])];
}

/** Every byte of the file from `offset` to its end now, or an empty buffer when it is missing. */
function readFrom(path: string, offset: number): Buffer {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return Buffer.alloc(0);
  }
  try {
    const chunks: Buffer[] = [];
    for (let at = offset; ; ) {
      const buf = Buffer.alloc(1 << 16);
      const n = readSync(fd, buf, 0, buf.length, at);
      if (n === 0) break;
      chunks.push(buf.subarray(0, n));
      at += n;
    }
    return Buffer.concat(chunks);
  } finally {
    closeSync(fd);
  }
}

/**
 * Runs `devd verify <args>` again in its own transient user unit, so it outlives the session,
 * shows its log on this process's stdout and returns its exit status.
 */
export async function detachedVerify(
  args: readonly string[],
  card: string,
  home: string,
  deps: CliDeps,
  logger: Logger,
  command: "verify" | "ship" = "verify",
): Promise<number> {
  const exec = deps.exec ?? run;
  const stamp = deps.clock.now();
  const safe = safeUnitCard(card);
  const unit = `devd-${command}-${safe}-${stamp}`;
  const dir = join(home, "tmp", "verify-log");
  const log = join(dir, `${safe}-${stamp}.log`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(log, "");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
  const names = Object.keys(env).filter(
    (k) =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) &&
      k !== DETACHED_VARIABLE &&
      k !== LOG_VARIABLE &&
      k !== SESSION_VARIABLE,
  );
  // The unit must not name the session in `DEVD_SESSION_ID`: the session stop kills each
  // process whose environment does. The handoff name keeps the caller's identity.
  const handoff = projectCallerId(deps.env);
  const fail = (reason: string) => {
    deps.err(`devd ${command}: ${card}: detach-failed: ${reason}\n`);
    return EXIT_FAIL;
  };
  const started = await exec(
    {
      cmd: UNIT_TOOL,
      args: [
        "--user",
        "--unit",
        unit,
        "--collect",
        "--same-dir",
        ...names.flatMap((n) => ["--setenv", n]),
        ...(handoff === undefined ? [] : ["--setenv", `${HANDOFF_SESSION}=${handoff}`]),
        "--setenv",
        `${DETACHED_VARIABLE}=1`,
        "--setenv",
        `${LOG_VARIABLE}=${log}`,
        ...selfCommand(),
        command,
        ...args,
      ],
      purpose: `start the ${command} in its own unit`,
      timeoutMs: SYSTEMD_TIMEOUT_MS,
      cwd: deps.cwd,
      env,
    },
    { clock: deps.clock, logger },
  );
  if (!started.ok) return fail(started.error.kind);
  if (started.value.exitCode !== 0)
    return fail(`systemd-run exited ${started.value.exitCode ?? "without a status"}`);
  // The unit records the result, so a stop of this process cannot lose it.
  deps.handedOff?.();
  return follow(log, unit, card, deps, exec, env, logger, command);
}

type Exec = NonNullable<CliDeps["exec"]>;

/** The exit status in `<log>.status`, or null while the file is missing. */
function statusOf(log: string): number | null {
  const file = `${log}.status`;
  if (!existsSync(file)) return null;
  const n = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
  return Number.isNaN(n) ? EXIT_FAIL : n;
}

/** True when `systemctl` says the unit has ended. */
async function unitEnded(
  unit: string,
  exec: Exec,
  env: Record<string, string>,
  deps: CliDeps,
  logger: Logger,
): Promise<boolean> {
  const res = await exec(
    {
      cmd: "systemctl",
      args: ["--user", "is-active", unit],
      purpose: "check the verification unit",
      timeoutMs: SYSTEMD_TIMEOUT_MS,
      env,
    },
    { clock: deps.clock, logger },
  );
  const state = res.ok ? res.value.stdout.trim() : "";
  return state === "inactive" || state === "failed";
}

/** Shows the log on stdout until the status file exists, and returns that status. */
async function follow(
  log: string,
  unit: string,
  card: string,
  deps: CliDeps,
  exec: Exec,
  env: Record<string, string>,
  logger: Logger,
  command: string,
): Promise<number> {
  let offset = 0;
  // The decoder keeps a character that a read cuts in two until its rest arrives.
  const decoder = new StringDecoder("utf8");
  const drain = () => {
    const bytes = readFrom(log, offset);
    offset += bytes.length;
    const text = decoder.write(bytes);
    if (text !== "") deps.out(text);
  };
  for (let poll = 1; ; poll++) {
    drain();
    const done = statusOf(log);
    if (done !== null) {
      drain();
      return done;
    }
    if (poll % ACTIVE_CHECK_POLLS === 0 && (await unitEnded(unit, exec, env, deps, logger))) {
      // The unit may have written its status just before it ended: read once more.
      drain();
      const last = statusOf(log);
      if (last !== null) return last;
      deps.err(
        `devd ${command}: ${card}: detach-failed: unit ${unit} ended without a status; see ${log}\n`,
      );
      return EXIT_FAIL;
    }
    await deps.clock.sleep(POLL_MS);
  }
}

/**
 * Runs `body` as the inner run of a detached verify: its output goes to the log file only,
 * and its exit status to `<log>.status` once it ends.
 */
export async function loggedVerify(
  log: string,
  deps: CliDeps,
  body: (deps: CliDeps) => Promise<number>,
): Promise<number> {
  const write = (text: string) => appendFileSync(log, text);
  let code: number = EXIT_FAIL;
  try {
    code = await body({ ...deps, out: write, err: write, notice: write });
  } catch (e) {
    write(`devd verify: ${String(e)}\n`);
  } finally {
    const tmp = `${log}.status.tmp`;
    writeFileSync(tmp, `${code}\n`);
    renameSync(tmp, `${log}.status`);
  }
  return code;
}
