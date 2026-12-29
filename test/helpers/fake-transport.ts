import { READY_SCRIPT } from "../../src/cli/doctor.ts";
import type { Clock } from "../../src/core/clock.ts";
import { err, type Ok, ok, type Result } from "../../src/core/result.ts";
import type { RunOutput } from "../../src/core/run.ts";
import type { ExecOptions, Transport, TransportError } from "../../src/remote/transport.ts";

export type Canned = {
  readonly machine: string;
  readonly argv: readonly string[];
  readonly result: Result<RunOutput, TransportError>;
};

export type TransportCall = {
  readonly machine: string;
  readonly argv: readonly string[];
  readonly opts: ExecOptions;
};

/** A command that ran and exited with `exitCode`. */
export function ran(exitCode: number, stdout = "", stderr = ""): Ok<RunOutput> {
  return ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr,
    truncated: false,
    durationMs: 1,
  });
}

/** A transport that answers from a table of machine and argv, and records every call. */
export class FakeTransport implements Transport {
  readonly calls: TransportCall[] = [];
  readonly #table: readonly Canned[];

  constructor(table: readonly Canned[]) {
    this.#table = table;
  }

  async exec(machine: string, argv: readonly string[], opts: ExecOptions) {
    this.calls.push({ machine, argv, opts });
    const hit = this.#table.find(
      (c) => c.machine === machine && JSON.stringify(c.argv) === JSON.stringify(argv),
    );
    return (
      hit?.result ??
      err<TransportError>({
        kind: "invalid-request",
        detail: `the fake transport has no answer for ${machine}: ${argv.join(" ")}`,
      })
    );
  }
}

export function fakeTransport(table: readonly Canned[]): FakeTransport {
  return new FakeTransport(table);
}

export type Answer = Result<RunOutput, TransportError> | "throw";

/** A transport that answers from a list in order (the last repeats) and records each call. */
export class SequencedTransport implements Transport {
  readonly calls: TransportCall[] = [];
  readonly #answers: readonly Answer[];
  readonly #clock: Clock | undefined;
  readonly #tookMs: number;

  constructor(answers: readonly Answer[], clock?: Clock, tookMs = 0) {
    this.#answers = answers;
    this.#clock = clock;
    this.#tookMs = tookMs;
  }

  async exec(machine: string, argv: readonly string[], opts: ExecOptions) {
    const n = this.calls.length;
    this.calls.push({ machine, argv, opts });
    if (this.#clock !== undefined) await this.#clock.sleep(this.#tookMs);
    const a = this.#answers[Math.min(n, this.#answers.length - 1)];
    if (a === undefined || a === "throw") throw new Error("the fake transport threw");
    return a;
  }
}

export function sequencedTransport(
  answers: readonly Answer[],
  clock?: Clock,
  tookMs = 0,
): SequencedTransport {
  return new SequencedTransport(answers, clock, tookMs);
}

/** The command `devd doctor` runs on a machine to see that claude starts with the session PATH. */
const CLAUDE_VERSION_ARGV = [
  "sh",
  "-c",
  "p=$(printf '%s' \"$PATH\" | tr ':' '\\n' | grep -vxF -e '' -e \"$HOME/.local/bin\" | paste -sd: -); [ -z \"$p\" ] || p=\":$p\"; " +
    'PATH="$HOME/.local/bin$p" claude --version 2>&1',
];

/** The canned answer of a machine whose claude prints a version. */
export function claudeRuns(machine: string): Canned {
  return { machine, argv: CLAUDE_VERSION_ARGV, result: ran(0, "2.1.40 (Claude Code)\n") };
}

/** What `devd doctor` prints for a machine that is ready: the version, five tools, a login. */
export function readyOutput(version: string, login = true): string {
  const tools = ["git", "tmux", "gh", "bun", "claude"].map((t) => `tool ${t} ok`);
  return [`version ${version}`, ...tools, `login ${login ? "ok" : "fail"}`, ""].join("\n");
}

/** The canned answer of a machine that is bootstrapped: devd at `version`, the tools, logged in. */
export function workerReady(machine: string, version: string): Canned {
  return { machine, argv: ["sh", "-c", READY_SCRIPT], result: ran(0, readyOutput(version)) };
}
