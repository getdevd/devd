import { err, type Ok, ok, type Result } from "../../src/core/result.ts";
import type { RunOutput } from "../../src/core/run.ts";
import type { StartRequest } from "../../src/remote/start-request.ts";
import type { ExecOptions, Transport, TransportError } from "../../src/remote/transport.ts";
import type { StartReply, WorkerCallError, WorkerClient } from "../../src/remote/worker.ts";
import { ran } from "./fake-transport.ts";

/** One scripted answer to `start`: a result, or "throw" for a client that throws. */
export type StartAnswer = Result<StartReply, WorkerCallError> | "throw";

export type FakeWorker = WorkerClient & {
  /** Every `start` call, in order. */
  readonly starts: { readonly alias: string; readonly req: StartRequest }[];
  /** Every call of any verb, as `verb alias`. */
  readonly calls: string[];
};

/** The reply of a start that worked. */
export const startedReply = (over: Partial<Exclude<StartReply, { result: "failed" }>> = {}) =>
  ok<StartReply>({
    result: "started",
    session_id: "11111111-1111-4111-8111-111111111111",
    name: "eng:MOX-9",
    handle: "h1",
    cwd: "/r/a/.devd/worktrees/MOX-9",
    branch: "devd/MOX-9",
    secret_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ...over,
  });

export const failedReply = (reason: string) => ok<StartReply>({ result: "failed", reason });

export const noAnswer = (detail = "no answer within 180000 ms") =>
  err<WorkerCallError>({ kind: "no-answer", detail });

export const notRun = (detail = "no route") => err<WorkerCallError>({ kind: "not-run", detail });

export const badReply = (detail = "the reply is empty") =>
  err<WorkerCallError>({ kind: "bad-reply", detail });

/**
 * A worker client whose `start` answers from a list in order (the last repeats) and
 * records a snapshot of each call. `onStart` runs, and is awaited, inside each call before
 * it answers. The other verbs
 * are not scripted: a call to one fails the test.
 */
export function fakeWorker(
  answers: readonly (StartAnswer | ((req: StartRequest) => StartAnswer))[],
  onStart?: (req: StartRequest, n: number) => void | Promise<void>,
): FakeWorker {
  const starts: FakeWorker["starts"] = [];
  const calls: string[] = [];
  const unscripted = (verb: string) => async () => {
    calls.push(verb);
    throw new Error(`the fake worker does not script ${verb}`);
  };
  return {
    starts,
    calls,
    async start(alias, req) {
      const n = starts.length;
      starts.push({ alias, req: structuredClone(req) });
      calls.push(`start ${alias}`);
      await onStart?.(req, n);
      const answer = answers[Math.min(n, answers.length - 1)];
      const result = typeof answer === "function" ? answer(req) : answer;
      if (result === undefined || result === "throw") throw new Error("the fake worker threw");
      return result;
    },
    live: unscripted("live"),
    status: unscripted("status"),
    usage: unscripted("usage"),
    buckets: unscripted("buckets"),
    idle: unscripted("idle"),
    pane: unscripted("pane"),
    keys: unscripted("keys"),
    activity: unscripted("activity"),
    stop: unscripted("stop"),
    sweep: unscripted("sweep"),
    stopUnit: unscripted("stop-unit"),
    resume: unscripted("resume"),
    login: unscripted("login"),
  };
}

export type RoutedCall = {
  readonly machine: string;
  readonly argv: readonly string[];
  readonly opts: ExecOptions;
};

/**
 * A transport whose answer is chosen by a function of the call, which also sees the stdin
 * the call got. Records every call.
 */
export function routedTransport(
  route: (call: RoutedCall) => Result<RunOutput, TransportError>,
): Transport & { readonly calls: RoutedCall[] } {
  const calls: RoutedCall[] = [];
  return {
    calls,
    async exec(machine, argv, opts) {
      const call = { machine, argv, opts };
      calls.push(call);
      return route(call);
    },
  };
}

/**
 * The answers of a worker whose config already holds the project: the config read, and the
 * read-only checks of the clone and the env file. Undefined for any other call, which the
 * caller's own fake answers.
 */
export function configuredWorker(
  argv: readonly string[],
  projects: readonly string[] = ["p1", "p2", "p3"],
): Ok<RunOutput> | undefined {
  if (argv[0] === "git" && argv.includes("rev-parse")) return ran(0, ".git\n");
  if (argv[0] !== "sh" || argv[1] !== "-c") return undefined;
  if (argv[4] === "~/.devd/config.json")
    return ran(
      0,
      JSON.stringify({ projects: Object.fromEntries(projects.map((p) => [p, { repo: "/r/a" }])) }),
    );
  return argv.length === 5 ? ran(0) : undefined;
}

/**
 * The answer of a machine with no outside use to the sweep's read script: no load, no tmux
 * session, no process. Undefined for any other call.
 */
export function cleanOutsideRead(argv: readonly string[]): string | undefined {
  return argv[0] === "sh" && argv[1] === "-c" && argv[2]?.includes("LOAD")
    ? "LOAD 0.1\nTMUX 0\n"
    : undefined;
}
