import { expect, test } from "bun:test";
import { inCallContext, verbOf } from "../../../src/core/call-context.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LogRecord, MemoryLogger } from "../../../src/core/log.ts";
import { localTransport } from "../../../src/remote/transport.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import fixture from "../../fixtures/call-context/calls.json";

test("verbOf names the git subcommand, devd verb or command", () => {
  expect(verbOf(["git", "-C", "/w", "status", "--short"])).toBe("status");
  expect(verbOf(["git", "rev-parse", "HEAD"])).toBe("rev-parse");
  expect(verbOf(["git", "worktree", "remove", "/w"])).toBe("worktree");
  expect(verbOf(["devd", "runner", "status"])).toBe("runner");
  expect(verbOf(["gh", "pr", "list"])).toBe("gh");
});

const clock = new FakeClock();

function setup() {
  const logger = new MemoryLogger(clock);
  const transport = localTransport({ clock, logger });
  const records = () =>
    logger.lines.flatMap((l) =>
      l.kind === "process" ? [{ ...l, step: l.step ?? null, session: l.session ?? null }] : [],
    );
  return { transport, records };
}

const opts = { timeoutMs: 400 };

test("process records carry step and session from the context", async () => {
  const { transport, records } = setup();
  const calls = new TickCalls(clock);
  await transport.exec("m1", ["true"], opts);
  await calls.call("resumeCleared", () => transport.exec("m1", ["true"], opts));
  await inCallContext({ step: "checkSessions" }, () =>
    calls.call("worker.status m1", () => transport.exec("m1", ["true"], opts)),
  );
  await inCallContext({ step: "x", session: "s1" }, () => transport.exec("m1", ["true"], opts));
  const r = records();
  expect(r.map((x) => x.step)).toEqual([null, "resumeCleared", "checkSessions", "x"]);
  expect(r.map((x) => x.session)).toEqual([null, null, null, "s1"]);
  expect(r.every((x) => x.verb === "true")).toBe(true);
});

test("purposes match the base fixture", async () => {
  const { transport, records } = setup();
  for (const argv of fixture.calls) await transport.exec("m1", argv, opts);
  expect(records().map((r) => r.purpose)).toEqual(fixture.purposes);
});

test("two concurrent contexts do not mix their steps", async () => {
  const { transport, records } = setup();
  // Handshake: "a" starts its context first and waits until "b" has made its call.
  let release = () => {};
  const bDone = new Promise<void>((resolve) => {
    release = resolve;
  });
  await Promise.all([
    inCallContext({ step: "a" }, async () => {
      await bDone;
      await transport.exec("m1", ["true"], opts);
    }),
    inCallContext({ step: "b" }, async () => {
      await transport.exec("m1", ["true"], opts);
      release();
    }),
  ]);
  expect(records().map((r) => r.step)).toEqual(["b", "a"]);
});

test("a process record from before the three fields still parses, and a new one does too", () => {
  const old = {
    kind: "process",
    executable: "ssh",
    purpose: "transport: git on m1",
    exit_code: 0,
    timed_out: false,
    duration_ms: 3,
    truncated: false,
  };
  expect(LogRecord.safeParse(old).success).toBe(true);
  expect(
    LogRecord.safeParse({ ...old, verb: "status", session: null, step: "audit" }).success,
  ).toBe(true);
  expect(LogRecord.safeParse({ ...old, other: 1 }).success).toBe(false);
});
