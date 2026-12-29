import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { inCallScope } from "../../../src/core/call-scope.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { DEFAULT_MAX_OUTPUT_BYTES, run } from "../../../src/core/run.ts";
import { CHILD_START_HEADROOM_MS } from "../../helpers/budget.ts";
import { childEnv } from "../../helpers/env.ts";
import { killGroupQuietly, killOwnedGroup, ownedMembers, pollGroup } from "../../helpers/proc.ts";
import { pollUntil, realClock } from "../../helpers/race.ts";
import { sessionIdOf } from "../../helpers/session-id.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Every real child here: the controlled environment, with a HOME that does not exist. */
const CHILD_ENV = childEnv("/nonexistent/devd-test-home");

/**
 * The deadline of a child that should end at once. Short, so a hung child is killed and
 * reaped inside the default 5 s test budget; the logging test runs two in a row and has
 * its own budget.
 */
const CHILD_MS = CHILD_START_HEADROOM_MS;

function deps(start = 1_000) {
  const clock = new SupervisedClock(start);
  const logger = new MemoryLogger(clock);
  return { clock, logger };
}

describe("run(): the call scope", () => {
  test("an explicit abort kills and reaps a disposable child group", async () => {
    const { clock, logger } = deps();
    const abort = new AbortController();
    let pgid = 0;
    const pending = run(
      {
        cmd: "sh",
        // hygiene-allow real-deadline: the disposable child waits for the abort.
        args: ["-c", "sleep 1000 & sleep 1000"],
        purpose: "abort test",
        // hygiene-allow real-deadline: the supervised clock bounds the child.
        timeoutMs: 5_000,
        env: CHILD_ENV,
      },
      { clock, logger, signal: abort.signal, onSpawn: (pid) => (pgid = pid) },
    );
    try {
      expect(
        (await pollGroup(pgid, (members) => members.length >= 2)).length,
      ).toBeGreaterThanOrEqual(2);
      abort.abort();
      const result = await pending;
      expect(result.ok && result.value.signal).toBe("SIGKILL");
      expect(await pollGroup(pgid, (members) => members.length === 0)).toEqual([]);
    } finally {
      killGroupQuietly(pgid);
      await pending;
    }
  }, 15_000);
  // hygiene-allow real-deadline: a test title; nothing sleeps.
  test("aborting the scope of the call kills the child's group and reaps it", async () => {
    const scope = await import("../../../src/core/call-scope.ts").catch(() => null);
    expect(scope?.inCallScope).toBeDefined();
    if (scope === null) return;
    const { clock, logger } = deps();
    const abort = new AbortController();
    let pgid = 0;
    const pending = scope.inCallScope(
      { signal: abort.signal, label: "test", limitMs: 30_000 },
      () =>
        run(
          {
            cmd: "sh",
            // hygiene-allow real-deadline: the child hangs until the abort or the gate kills it.
            args: ["-c", "sleep 1000 & sleep 1000"],
            purpose: "scope abort test",
            // hygiene-allow real-deadline: a kill limit that never fires; the abort ends the child.
            timeoutMs: 5_000,
            env: CHILD_ENV,
          },
          { clock, logger, onSpawn: (pid) => (pgid = pid) },
        ),
    );
    try {
      const before = await pollGroup(pgid, (m) => m.length >= 2);
      expect(before.length).toBeGreaterThanOrEqual(2);
      abort.abort();
      const res = await pending;
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.timedOut).toBe(false);
      expect(res.value.exitCode).toBeNull();
      expect(res.value.signal).toBe("SIGKILL");
      expect(await pollGroup(pgid, (m) => m.length === 0)).toEqual([]);
    } finally {
      killGroupQuietly(pgid);
      await pending;
    }
  }, 15_000);
});

describe("run(): process group kill on timeout", () => {
  // hygiene-allow real-deadline: a test title; nothing sleeps.
  test("sh -c 'sleep 1000 & sleep 1000' times out and no process survives", async () => {
    const { clock, logger } = deps();
    let pgid = 0;
    const pending = run(
      {
        cmd: "sh",
        // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
        args: ["-c", "sleep 1000 & sleep 1000"],
        purpose: "timeout test",
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
        timeoutMs: 5_000,
        env: CHILD_ENV,
      },
      { clock, logger, onSpawn: (pid) => (pgid = pid) },
    );
    try {
      // Wait until both sleeps run, so the kill really has a background child to reach.
      const before = await pollGroup(pgid, (m) => m.length >= 2);
      expect(before.length).toBeGreaterThanOrEqual(2);
      clock.advance(5_000);
      const res = await pending;
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.timedOut).toBe(true);
      expect(res.value.exitCode).toBeNull();
      const after = await pollGroup(pgid, (m) => m.length === 0);
      expect(after).toEqual([]);
      expect(logger.lines).toEqual([
        {
          kind: "process",
          executable: "sh",
          purpose: "timeout test",
          exit_code: null,
          timed_out: true,
          duration_ms: 5_000,
          truncated: false,
          verb: null,
          session: null,
          step: null,
          at: 6_000,
        },
      ]);
    } finally {
      killGroupQuietly(pgid);
      // Reaped on every path: the kill ends the child, so this settles at once.
      await pending;
    }
  }, 15_000);

  test.each(["timeout", "abort"])(
    "%s settles inherited output without signalling an exited child group",
    async (ending) => {
      const { clock, logger } = deps();
      const abort = new AbortController();
      const children = new Set<Promise<unknown>>();
      const marker = `inherited-output-${randomUUID()}`;
      let pgid = 0;
      let finished = false;
      const pending = inCallScope(
        { signal: abort.signal, label: "inherited pipes", limitMs: 5_000, children },
        () =>
          run(
            {
              cmd: "sh",
              // hygiene-allow real-deadline: a disposable descendant holds output until explicit cleanup.
              args: ["-c", 'sh -c "sleep 1000 & wait" "$1" &', "held-output", marker],
              purpose: "inherited output",
              // hygiene-allow real-deadline: supervised safety limit; fake advance checks it was cancelled.
              timeoutMs: 5_000,
              env: CHILD_ENV,
            },
            { clock, logger, onSpawn: (pid) => (pgid = pid) },
          ),
      );
      void pending.then(() => {
        finished = true;
      });
      try {
        expect(children.size).toBe(1);
        await Promise.all([...children]);
        expect(finished).toBe(false);
        if (ending === "abort") abort.abort();
        else clock.advance(5_000);
        // hygiene-allow real-deadline: observe settlement; the fake deadline already fired.
        expect(await pollUntil(() => finished, 1_000)).toBe(true);
        const result = await pending;
        expect(result.ok && result.value.timedOut).toBe(ending === "timeout");
        expect(result.ok && result.value.exitCode).toBeNull();
        expect(clock.pendingTimers()).toBe(0);
        expect((await ownedMembers(pgid, marker)).length).toBeGreaterThan(0);
      } finally {
        await killOwnedGroup(pgid, marker);
        await pending;
      }
      expect(logger.lines[0]).toMatchObject({ kind: "process", timed_out: ending === "timeout" });
    },
  );

  test("a call that finishes before its timeout is not killed and leaves no timer", async () => {
    const { clock, logger } = deps();
    const res = await run(
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      { cmd: "sh", args: ["-c", "echo hi"], purpose: "quick", timeoutMs: 5_000, env: CHILD_ENV },
      { clock, logger },
    );
    expect(res.ok && res.value.stdout).toBe("hi\n");
    expect(res.ok && res.value.timedOut).toBe(false);
    expect(clock.pendingTimers()).toBe(0);
  });
});

describe("run(): stdin", () => {
  test("a child that reads stdin (cat) gets EOF at once", async () => {
    // Supervised, so a hung child is killed at its timeout.
    const { clock, logger } = deps();
    const res = await run(
      { cmd: "cat", purpose: "stdin test", timeoutMs: CHILD_MS, env: CHILD_ENV },
      { clock, logger },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.exitCode).toBe(0);
    expect(res.value.timedOut).toBe(false);
    expect(res.value.stdout).toBe("");
  });

  test("given stdin text is written and then closed", async () => {
    // Supervised, so a hung child is killed at its timeout.
    const { clock, logger } = deps();
    const res = await run(
      { cmd: "cat", purpose: "stdin text", timeoutMs: CHILD_MS, stdin: "hello\n", env: CHILD_ENV },
      { clock, logger },
    );
    expect(res.ok && res.value.stdout).toBe("hello\n");
  });
});

describe("run(): refusals", () => {
  test("a call without a timeout is refused and nothing starts", async () => {
    const { clock, logger } = deps();
    const marker = join(tempDir(), "started");
    const request = { cmd: "touch", args: [marker], purpose: "no timeout" };
    // @ts-expect-error timeoutMs is required by the type; this proves the runtime check too.
    const res = await run(request, { clock, logger }); // hygiene-allow no-timeout: the refusal under test
    expect(res).toEqual({ ok: false, error: { kind: "no-timeout" } });
    expect(existsSync(marker)).toBe(false);
    expect(logger.lines).toEqual([]);
  });

  test("a zero timeout is refused the same way", async () => {
    const { clock, logger } = deps();
    const marker = join(tempDir(), "started");
    const res = await run(
      { cmd: "touch", args: [marker], purpose: "zero", timeoutMs: 0, env: CHILD_ENV },
      { clock, logger },
    );
    expect(res).toEqual({ ok: false, error: { kind: "no-timeout" } });
    expect(existsSync(marker)).toBe(false);
  });

  test("a missing executable is a typed spawn failure, and is logged", async () => {
    const { clock, logger } = deps();
    const res = await run(
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      { cmd: "devd-no-such-command-xyz", purpose: "missing", timeoutMs: 1_000, env: CHILD_ENV },
      { clock, logger },
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("spawn-failed");
    expect(logger.lines[0]).toMatchObject({
      kind: "process",
      executable: "devd-no-such-command-xyz",
      purpose: "missing",
      exit_code: null,
      timed_out: false,
    });
  });
});

describe("run(): output cap", () => {
  test("the default cap is 1 MiB", () => {
    expect(DEFAULT_MAX_OUTPUT_BYTES).toBe(1_048_576);
  });

  test("a child that prints more than the default cap returns exactly the cap, truncated", async () => {
    const { clock, logger } = deps();
    const res = await run(
      {
        cmd: "sh",
        args: ["-c", "head -c 3000000 /dev/zero | tr '\\0' a"],
        purpose: "big",
        timeoutMs: CHILD_MS,
        env: CHILD_ENV,
      },
      { clock, logger },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.stdout.length).toBe(1_048_576);
    expect(res.value.stdout).toBe("a".repeat(1_048_576));
    expect(res.value.truncated).toBe(true);
    expect(res.value.exitCode).toBe(0);
    expect(logger.lines[0]).toMatchObject({ truncated: true });
  });

  test("a set cap is honoured exactly, on stderr too", async () => {
    const { clock, logger } = deps();
    const res = await run(
      {
        cmd: "sh",
        args: ["-c", "head -c 5000 /dev/zero | tr '\\0' b >&2"],
        purpose: "small cap",
        timeoutMs: CHILD_MS,
        env: CHILD_ENV,
        maxOutputBytes: 1_000,
      },
      { clock, logger },
    );
    expect(res.ok && res.value.stderr).toBe("b".repeat(1_000));
    expect(res.ok && res.value.truncated).toBe(true);
  });

  test("keepOutput end keeps the last bytes of an output above the cap", async () => {
    const { clock, logger } = deps();
    const res = await run(
      {
        cmd: "sh",
        args: ["-c", "head -c 300000 /dev/zero | tr '\\0' a; printf LAST"],
        purpose: "tail",
        timeoutMs: CHILD_MS,
        env: CHILD_ENV,
        maxOutputBytes: 1_000,
        keepOutput: "end",
      },
      { clock, logger },
    );
    expect(res.ok && res.value.stdout).toBe(`${"a".repeat(996)}LAST`);
    expect(res.ok && res.value.truncated).toBe(true);
  });

  test("keepOutput end leaves an output under the cap whole", async () => {
    const { clock, logger } = deps();
    const res = await run(
      {
        cmd: "sh",
        args: ["-c", "printf 0123456789"],
        purpose: "tail small",
        timeoutMs: CHILD_MS,
        env: CHILD_ENV,
        maxOutputBytes: 10,
        keepOutput: "end",
      },
      { clock, logger },
    );
    expect(res.ok && res.value.stdout).toBe("0123456789");
    expect(res.ok && res.value.truncated).toBe(false);
  });

  test("output under the cap is whole and not truncated", async () => {
    const { clock, logger } = deps();
    const res = await run(
      {
        cmd: "sh",
        args: ["-c", "printf 0123456789"],
        purpose: "small",
        timeoutMs: CHILD_MS,
        env: CHILD_ENV,
        maxOutputBytes: 10,
      },
      { clock, logger },
    );
    expect(res.ok && res.value.stdout).toBe("0123456789");
    expect(res.ok && res.value.truncated).toBe(false);
  });
});

describe("run(): logging", () => {
  test("a successful and a failed call are each logged with name, purpose, exit, timeout flag and clock duration", async () => {
    const { clock, logger } = deps(50_000);
    const okRes = await run(
      {
        cmd: "/bin/sh",
        args: ["-c", "exit 0"],
        purpose: "succeeds",
        timeoutMs: CHILD_MS,
        env: CHILD_ENV,
      },
      { clock, logger, onSpawn: () => clock.advance(1_234) },
    );
    const failRes = await run(
      {
        cmd: "/bin/sh",
        args: ["-c", "exit 3"],
        purpose: "fails",
        timeoutMs: CHILD_MS,
        env: CHILD_ENV,
      },
      { clock, logger, onSpawn: () => clock.advance(777) },
    );
    expect(okRes.ok && okRes.value.durationMs).toBe(1_234);
    expect(failRes.ok && failRes.value.exitCode).toBe(3);
    expect(logger.lines).toEqual([
      {
        kind: "process",
        executable: "sh",
        purpose: "succeeds",
        exit_code: 0,
        timed_out: false,
        duration_ms: 1_234,
        truncated: false,
        verb: null,
        session: null,
        step: null,
        at: 51_234,
      },
      {
        kind: "process",
        executable: "sh",
        purpose: "fails",
        exit_code: 3,
        timed_out: false,
        duration_ms: 777,
        truncated: false,
        verb: null,
        session: null,
        step: null,
        at: 52_011,
      },
    ]);
  }, 15_000);
});

describe("run(): the stdout stream", () => {
  test("onStdout gets the child's stdout while it runs, in the same bytes run() returns", async () => {
    const { clock, logger } = deps();
    const seen: string[] = [];
    const res = await run(
      {
        cmd: "sh",
        args: ["-c", "printf 'one\\ntwo\\n'; printf 'three\\n'"],
        purpose: "stdout stream test",
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
        timeoutMs: CHILD_MS,
        env: CHILD_ENV,
      },
      { clock, logger, onStdout: (t) => seen.push(t) },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.stdout).toBe("one\ntwo\nthree\n");
    expect(seen.join("")).toBe("one\ntwo\nthree\n");
  });
});

describe("spawnDetached()", () => {
  test("starts a child that runs in a session of its own, with no stdio", async () => {
    const mod = await import("../../../src/core/run.ts");
    expect(mod.spawnDetached).toBeDefined();
    const { clock, logger } = deps();
    const dir = tempDir();
    const fifo = join(dir, "fifo");
    const make = await run(
      {
        cmd: "mkfifo",
        args: [fifo],
        purpose: "make a fifo",
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
        timeoutMs: CHILD_MS,
        env: CHILD_ENV,
      },
      { clock, logger },
    );
    expect(make.ok && make.value.exitCode).toBe(0);
    const spawnDetached = mod.spawnDetached;
    if (spawnDetached === undefined) return;
    const child = spawnDetached(
      [
        "sh",
        "-c",
        `echo "$(${sessionIdOf("$$")})|$(${sessionIdOf(String(process.pid))})" > "${fifo}"`,
      ],
      { env: CHILD_ENV, cwd: dir },
    );
    child.unref();
    try {
      // The read blocks until the child writes: a handshake, not a wait on time.
      const read = await run(
        {
          cmd: "cat",
          args: [fifo],
          purpose: "read what the detached child wrote",
          // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
          timeoutMs: CHILD_MS,
          env: CHILD_ENV,
        },
        { clock, logger },
      );
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      const [childSid = "", ours = ""] = read.value.stdout.trim().split("|");
      expect(childSid.trim()).not.toBe("");
      expect(childSid.trim()).not.toBe(ours.trim());
      expect(childSid.trim()).toBe(String(child.pid));
    } finally {
      // The child leads its own session, so its pid is its group: kill it and wait for it.
      killGroupQuietly(child.pid);
      expect(await pollGroup(child.pid, (m) => m.length === 0)).toEqual([]);
    }
  });
});

describe("run(): bounded cancellation cleanup", () => {
  test("a supervisor that ignores TERM is forcibly reaped at its grace deadline", async () => {
    const ready = join(tempDir(), "ready");
    const { clock, logger } = deps();
    const abort = new AbortController();
    let pgid = 0;
    const pending = run(
      {
        cmd: "sh",
        // hygiene-allow real-deadline: this child hangs until cancellation forcibly kills it.
        args: ["-c", `trap '' TERM; echo ready > "${ready}"; sleep 1000 & wait`],
        purpose: "test: bounded cancellation grace",
        // hygiene-allow real-deadline: a fallback child kill limit; cancellation and the fake grace clock end it.
        timeoutMs: 10_000,
        abortGraceMs: 500,
        env: CHILD_ENV,
      },
      {
        clock,
        logger,
        signal: abort.signal,
        onSpawn: (pid) => {
          pgid = pid;
        },
      },
    );
    try {
      expect(await pollUntil(() => existsSync(ready), 5_000)).toBe(true);
      abort.abort();
      clock.advance(499);
      expect((await pollGroup(pgid, (m) => m.length > 0)).length).toBeGreaterThan(0);
      clock.advance(1);
      const result = await pending;
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.signal).toBe("SIGKILL");
      expect(result.value.timedOut).toBe(false);
      expect(await pollGroup(pgid, (m) => m.length === 0)).toEqual([]);
      clock.advance(10_000);
    } finally {
      killGroupQuietly(pgid);
      await pending;
    }
  }, 15_000);
});

test("graceful cancellation kills a TERM-ignoring member after its leader exits", async () => {
  const dir = tempDir();
  const ready = join(dir, "member-ready");
  const { clock, logger } = deps();
  const abort = new AbortController();
  let pgid = 0;
  const pending = run(
    {
      cmd: "sh",
      args: [
        "-c",
        // hygiene-allow real-deadline: the member hangs until the test or cancellation kills it.
        `trap 'exit 0' TERM; sh -c 'trap "" TERM; echo ready > "${ready}"; exec sleep 1000' >/dev/null 2>&1 & wait`,
      ],
      purpose: "test: reap group after supervisor exits",
      // hygiene-allow real-deadline: the abort, not the safety deadline, ends the child.
      timeoutMs: 10_000,
      abortGraceMs: 500,
      env: CHILD_ENV,
    },
    {
      clock,
      logger,
      signal: abort.signal,
      onSpawn: (pid) => {
        pgid = pid;
      },
    },
  );
  try {
    expect(await pollUntil(() => existsSync(ready), 5_000)).toBe(true);
    abort.abort();
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(await pollGroup(pgid, (m) => m.length === 0, 5_000)).toEqual([]);
  } finally {
    killGroupQuietly(pgid);
    await pending;
  }
}, 15_000);

describe("tracker cancellation", () => {
  test("cancelled tracker HTTP request lets the caller process exit", async () => {
    let received = 0;
    let disconnected = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        received++;
        if (received === 1)
          return Response.json({ data: { teams: { nodes: [{ states: { nodes: [] } }] } } });
        await new Promise<void>((resolve) =>
          request.signal.addEventListener(
            "abort",
            () => {
              disconnected = true;
              resolve();
            },
            { once: true },
          ),
        );
        return new Response("{}", { status: 200 });
      },
    });
    const script = `
    import { linearTracker } from "./src/trackers/linear.ts";
    import { TickCalls } from "./src/tick/calls.ts";
    import { realClock } from "./test/helpers/race.ts";
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => realFetch("http://127.0.0.1:${server.port}/graphql", init);
    const tracker = linearTracker("local", ${JSON.stringify({ kind: "linear", workspace: "local", team: "LOCAL", api_key_env: "FAKE", states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" } })}, "fake-local-key");
    const ordinary = await tracker.states();
    if (!ordinary.ok) throw new Error("ordinary call failed");
    try { await new TickCalls(realClock, { budgetMs: 1500, callMs: 200 }).call("local", () => tracker.states()); } catch {}
    console.log("returned");
  `;
    const clock = realClock;
    const deadlineMs = 1_500;
    let finished = false;
    const abort = new AbortController();
    const pending = run(
      {
        cmd: process.execPath,
        args: ["-e", script],
        purpose: "local tracker cancellation regression",
        // hygiene-allow real-deadline: bounds real client startup and cancellation cleanup.
        timeoutMs: 15_000,
        env: CHILD_ENV,
      },
      {
        clock,
        logger: new MemoryLogger(clock),
        signal: abort.signal,
      },
    ).then((result) => {
      finished = true;
      return result;
    });
    try {
      expect(await pollUntil(() => received === 2, 10_000)).toBe(true);
      expect(await pollUntil(() => finished, deadlineMs)).toBe(true);
      const result = await pending;
      expect(received).toBe(2);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("child did not start");
      expect(result.value.timedOut).toBe(false);
      expect(result.value.exitCode).toBe(0);
      expect(disconnected).toBe(true);
      expect(result.value.stdout).toContain("returned");
    } finally {
      abort.abort();
      server.stop(true);
      await pending;
    }
  }, 20_000);
});
