import { hostname } from "node:os";
import { join } from "node:path";
import { devdHome, loadConfig } from "../core/config.ts";
import type { EventSink } from "../core/events.ts";
import { Store } from "../core/store.ts";
import { isHelpRequest } from "./args.ts";
import { type CliDeps, noticeOf } from "./deps.ts";
import { hqCallOf } from "./hq-call.ts";
import { hqEventSink } from "./hq-events.ts";
import { projectCallerId } from "./session-project.ts";

/** The gate commands whose failures are recorded. */
const GATE_COMMANDS: ReadonlySet<string> = new Set(["review", "ship", "done", "verify", "pmv"]);

/** The longest the recorded error line may be. */
const LINE_MAX = 200;
/** The most text kept of a line that has not ended. */
const BUFFER_MAX = 8192;

/** The flags of `devd verify` that run no gate: they reset a block or ask for a reset. */
const VERIFY_CONTROL_FLAGS = ["--reset", "--request-reset"];

/**
 * True for a run of a gate command, whose result is recorded. A subcommand that reads or
 * changes review or verify state (`review report`, `review reply`, `pmv waive`, `verify queue`,
 * `verify --reset`) runs no gate and is not recorded.
 */
export function isGateCommand(name: string, args: readonly string[]): boolean {
  if (!GATE_COMMANDS.has(name)) return false;
  if (name === "ship" || name === "done") return true;
  const first = args[0];
  if (first !== undefined && !first.startsWith("-")) return false;
  return name !== "verify" || !args.some((a) => VERIFY_CONTROL_FLAGS.some((f) => a.startsWith(f)));
}

/** Reads the first non-blank line out of text that arrives in pieces. */
class FirstLine {
  /** The first non-blank line that ended, cut to 200 characters. */
  first: string | null = null;
  /** The kept start of the line still open, and whether all of it so far is blank. */
  open = "";
  openBlank = true;

  /** Takes the end of one finished line: true when it was the first non-blank one. */
  #finish(piece: string): boolean {
    const nonBlank = !this.openBlank || piece.trim() !== "";
    const whole = this.open + piece;
    this.open = "";
    this.openBlank = true;
    if (nonBlank) this.first = whole.slice(0, LINE_MAX);
    return nonBlank;
  }

  add(text: string): void {
    if (this.first !== null) return;
    const pieces = text.split("\n");
    const last = pieces.pop() ?? "";
    if (pieces.some((piece) => this.#finish(piece))) return;
    this.open = (this.open + last).slice(0, BUFFER_MAX);
    if (last.trim() !== "") this.openBlank = false;
  }

  line(): string {
    return this.first ?? (this.openBlank ? "" : this.open);
  }
}

/** A recorded line: digits as `#`, cut to 200 characters. */
const masked = (line: string): string => line.replace(/\d/g, "#").slice(0, LINE_MAX);

/** The first non-blank line of `text`, or "". */
function firstLineOf(text: string): string {
  const reader = new FirstLine();
  reader.add(`${text}\n`);
  return reader.line();
}

/**
 * Wraps `err` to see the first non-blank line written through it. Every write still goes to
 * the real `err`. `line` gives that line with digits as `#`, cut to 200 characters.
 */
export function watchErr(err: (text: string) => void): {
  readonly err: (text: string) => void;
  readonly line: () => string;
} {
  const reader = new FirstLine();
  return {
    err: (text) => {
      reader.add(text);
      err(text);
    },
    line: () => masked(reader.line()),
  };
}
type EventData = Parameters<EventSink["append"]>[1];

/** Writes one event to HQ's store from a worker, else to the local store. Throws on a local failure. */
async function write(deps: CliDeps, kind: string, data: EventData): Promise<void> {
  const call = hqCallOf(deps);
  if (call !== null) {
    await hqEventSink(call, deps.clock, (text) => deps.err(text)).append(kind, data);
    return;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) throw new Error("the config cannot be read");
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) throw new Error("the store cannot be opened");
  try {
    store.value.appendEvent(kind, data);
  } finally {
    store.value.close();
  }
}

/**
 * Records the result of a gate command run by a session: `command.failed` for a non-zero
 * exit, else `command.ok`. A failed write prints one warning and changes nothing else.
 */
export async function recordCommand(
  deps: CliDeps,
  name: string,
  exit: number,
  line: string,
): Promise<void> {
  const session = projectCallerId(deps.env) ?? "";
  if (session === "") return;
  const card = deps.env.DEVD_CARD ?? "";
  const base = { session, card: card === "" ? null : card, command: name };
  const key = [card, name].join("|");
  const kind = exit === 0 ? "command.ok" : "command.failed";
  try {
    await write(deps, kind, exit === 0 ? { ...base, key } : { ...base, exit, key, line });
  } catch (e) {
    deps.err(`devd: could not record ${kind}: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

/**
 * Records that a gate command run by a session starts: one `command.started` with the pid and the
 * host of the process. The later `command.ok` or `command.failed` of the same card and command
 * settles it. A failed write changes nothing.
 */
async function recordStart(deps: CliDeps, name: string): Promise<void> {
  const session = projectCallerId(deps.env) ?? "";
  if (session === "") return;
  const card = deps.env.DEVD_CARD ?? "";
  try {
    await write({ ...deps, err: () => {} }, "command.started", {
      session,
      card: card === "" ? null : card,
      command: name,
      pid: process.pid,
      host: hostname(),
    });
  } catch {
    // Best effort and silent: the write of the result that follows warns when the store is broken.
  }
}

/**
 * Runs a command; for a gate command run by a session, records its result afterwards. The
 * command sees an `err` that passes every write through to the real one, a `notice` that
 * writes to the caller's own writer and is not read for the recorded line, and a `failure`
 * that takes the reason of a failure printed on stdout. The first non-blank reported reason
 * is the recorded line; without one, the first `err` line is.
 */
export async function runRecorded(
  name: string,
  args: readonly string[],
  deps: CliDeps,
  run: (deps: CliDeps) => number | Promise<number>,
): Promise<number> {
  if (!isGateCommand(name, args) || projectCallerId(deps.env) === undefined) return run(deps);
  await recordStart(deps, name);
  const watch = watchErr(deps.err);
  let reported = "";
  const failure = (reason: string) => {
    if (reported === "") reported = firstLineOf(reason);
  };
  // A detached verify records its own result from its unit, which outlives this process.
  let handedOff = false;
  const exit = await run({
    ...deps,
    err: watch.err,
    notice: noticeOf(deps),
    failure,
    handedOff: () => {
      handedOff = true;
    },
  });
  if (handedOff) return exit;
  // A help request is not a failed command: the router prints the usage and nothing is recorded.
  if (isHelpRequest(args, watch.line())) return exit;
  await recordCommand(deps, name, exit, reported === "" ? watch.line() : masked(reported));
  return exit;
}
