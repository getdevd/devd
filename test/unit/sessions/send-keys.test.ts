import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import type { TransportError } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import {
  describeSessionError,
  type SessionRef,
  type SessionRunner,
} from "../../../src/sessions/runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { type RoutedCall, routedTransport } from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const T = '-n it\'s "a" $HOME `x` é ✓ 日本';

const ref: SessionRef = {
  sessionId: ID,
  name: "eng:A-1",
  runtime: "claude",
  handle: `devd-session-${ID}`,
};

const TEXT_ARGV = ["tmux", "-L", `devd-${ID}`, "send-keys", "-t", `devd-${ID}`, "-l", "--", T];
const ENTER_ARGV = ["tmux", "-L", `devd-${ID}`, "send-keys", "-t", `devd-${ID}`, "Enter"];
// hygiene-allow real-deadline: an expected value, not a wait.
const PANE_TIMEOUT_MS = 10_000;
// hygiene-allow real-deadline: an expected value, not a wait.
const VERB_TIMEOUT_MS = 30_000;

function output(over: Partial<RunOutput> = {}): RunOutput {
  return {
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 1,
    ...over,
  };
}

type Keys = { readonly text: string } | "Enter";

const LOCAL_CASES: [string, Keys, string[]][] = [
  ["text", { text: T }, TEXT_ARGV],
  ["Enter", "Enter", ENTER_ARGV],
];

const REMOTE_CASES: [string, Keys, Record<string, unknown>][] = [
  ["text", { text: T }, { session_id: ID, text: T }],
  ["Enter", "Enter", { session_id: ID, enter: true }],
];

function localSetup(reply: (req: RunRequest) => Result<RunOutput, RunError>) {
  const home = tempDir();
  mkdirSync(join(home, ".claude"));
  const requests: RunRequest[] = [];
  const clock = new FakeClock(1_000);
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(home, "locks"),
    model: "claude-opus-5-5",
    env: { HOME: home, XDG_RUNTIME_DIR: "/run/user/1000" },
    newId: () => ID,
    sandbox: { passed: false },
    exec: async (req) => {
      requests.push(req);
      return reply(req);
    },
  });
  return { runner, requests };
}

describe("claude session runner: sendKeys", () => {
  test.each(LOCAL_CASES)(
    "%s runs exactly one tmux send-keys, with the pane timeout",
    async (_what, keys, argv) => {
      const s = localSetup(() => ok(output()));
      expect(s.runner.sendKeys).toBeDefined();
      const res = await s.runner.sendKeys(ref, keys);
      expect(res).toEqual(ok(undefined));
      expect(s.requests).toHaveLength(1);
      expect(s.requests[0]?.cmd).toBe("tmux");
      expect(s.requests[0]?.args).toEqual(argv.slice(1));
      expect(s.requests[0]?.timeoutMs).toBe(PANE_TIMEOUT_MS);
    },
  );

  test.each(LOCAL_CASES)(
    "a failed %s call is a keys-failed error with tmux's message",
    async (_what, keys, argv) => {
      const s = localSetup(() => ok(output({ exitCode: 1, stderr: "no space for key\n" })));
      expect(s.runner.sendKeys).toBeDefined();
      const res = await s.runner.sendKeys(ref, keys);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error.kind).toBe("keys-failed");
      expect(res.error.detail).toContain("no space for key");
      expect(s.requests).toHaveLength(1);
      expect(s.requests[0]?.args).toEqual(argv.slice(1));
      expect(s.requests[0]?.timeoutMs).toBe(PANE_TIMEOUT_MS);
    },
  );

  test("tmux that cannot run is a keys-failed error", async () => {
    const s = localSetup(() => err({ kind: "spawn-failed", executable: "tmux", detail: "ENOENT" }));
    expect(s.runner.sendKeys).toBeDefined();
    const res = await s.runner.sendKeys(ref, "Enter");
    expect(res.ok ? null : res.error.kind).toBe("keys-failed");
    expect(res.ok ? "" : res.error.detail).toContain("ENOENT");
  });
});

const unexpected = async (): Promise<never> => {
  throw new Error("the remote runner used the local runner");
};

/** A local runner that fails the test on any call. */
const noLocalCalls: SessionRunner = {
  start: unexpected,
  stop: unexpected,
  resume: unexpected,
  status: unexpected,
  usage: unexpected,
  buckets: unexpected,
  idle: unexpected,
  pane: unexpected,
  sendKeys: unexpected,
  activity: unexpected,
  machineSessions: unexpected,
  outsideWork: unexpected,
  detach: unexpected,
  once: unexpected,
};

function remote(route: (call: RoutedCall) => Result<RunOutput, TransportError>) {
  const transport = routedTransport(route);
  const runner = runnerFor("vm", workerClient(transport), noLocalCalls);
  return { runner, transport };
}

function expectOneKeysCall(
  transport: { readonly calls: readonly RoutedCall[] },
  stdin: Record<string, unknown>,
) {
  expect(transport.calls).toHaveLength(1);
  const call = transport.calls[0];
  expect(call?.machine).toBe("vm");
  expect(call?.argv).toEqual(["devd", "worker", "keys"]);
  expect(call?.opts.timeoutMs).toBe(VERB_TIMEOUT_MS);
  expect(JSON.parse(call?.opts.stdin ?? "null")).toEqual(stdin);
}

const okReply = () => ran(0, `${JSON.stringify({ result: "ok" })}\n`);

describe("remote session runner: sendKeys", () => {
  test.each(REMOTE_CASES)("%s is one keys worker call", async (_what, keys, stdin) => {
    const s = remote(okReply);
    expect(s.runner.sendKeys).toBeDefined();
    expect(await s.runner.sendKeys(ref, keys)).toEqual(ok(undefined));
    expectOneKeysCall(s.transport, stdin);
  });

  const asText = (res: Result<void, { kind: string; detail: string }>) =>
    res.ok ? null : res.error;

  test("a failed reply is the machine's reason, as a keys-failed error", async () => {
    const s = remote(() => ran(1, `${JSON.stringify({ result: "failed", reason: "x" })}\n`));
    expect(s.runner.sendKeys).toBeDefined();
    const res = await s.runner.sendKeys(ref, { text: T });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(describeSessionError(res.error)).toBe(
      "could not type into the session's terminal: machine vm: x",
    );
    expectOneKeysCall(s.transport, { session_id: ID, text: T });
  });

  test("an unknown reply is an error that says the worker said unknown", async () => {
    const s = remote(() => ran(0, `${JSON.stringify({ result: "unknown", session_id: ID })}\n`));
    expect(s.runner.sendKeys).toBeDefined();
    const res = await s.runner.sendKeys(ref, "Enter");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(describeSessionError(res.error)).toBe(
      "could not type into the session's terminal: machine vm: the worker said unknown",
    );
    expectOneKeysCall(s.transport, { session_id: ID, enter: true });
  });

  test.each<[string, Result<RunOutput, TransportError>, string]>([
    [
      "a transport that did not run",
      err({ kind: "unreachable", detail: "refused" }),
      "the call did not run: refused",
    ],
    [
      "a timeout",
      err({ kind: "timeout", timeoutMs: VERB_TIMEOUT_MS }),
      `no answer: no answer within ${VERB_TIMEOUT_MS} ms`,
    ],
    ["a reply that is not JSON", ran(0, "oops\n"), "bad reply: the reply is not one JSON object"],
  ])("%s is a keys-failed error", async (_what, reply, detail) => {
    const s = remote(() => reply);
    expect(s.runner.sendKeys).toBeDefined();
    const res = await s.runner.sendKeys(ref, { text: T });
    expect(asText(res)).toEqual({ kind: "keys-failed", detail: `machine vm: ${detail}` });
    expectOneKeysCall(s.transport, { session_id: ID, text: T });
  });
});
