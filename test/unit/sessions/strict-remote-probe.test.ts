import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { currentProbe } from "../../../src/sessions/ref.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ref = {
  sessionId: "11111111-1111-4111-8111-111111111111",
  name: "tl:p",
  runtime: "remote",
  handle: "unit",
  startedAtMs: 123,
  attemptHash: "a".repeat(64),
};
const positive = (attempt = ref.attemptHash) =>
  ran(
    0,
    JSON.stringify({ result: "ok", session_id: ref.sessionId, attempt_hash: attempt, live: true }),
  );

describe("strict remote liveness deadline", () => {
  test("pre-abort makes no transport call or local status fallback", async () => {
    const local = new StubRunner();
    local.status = async () => {
      throw new Error("no status fallback");
    };
    let calls = 0;
    const client = workerClient({
      exec: async () => {
        calls++;
        return positive();
      },
    });
    const runner = runnerFor("vm", client, local, new FakeClock(), () => true);
    const abort = new AbortController();
    abort.abort();
    expect(await runner.probeLive?.(ref, { timeoutMs: 100, signal: abort.signal })).toMatchObject({
      ok: false,
    });
    expect(calls).toBe(0);
  });

  test("deadline aborts and settles the transport before rejecting a late positive", async () => {
    const clock = new FakeClock();
    let settled = false;
    let seenSignal: AbortSignal | undefined;
    const client = workerClient({
      exec: async (_machine, _argv, opts) => {
        seenSignal = opts.signal;
        await new Promise<void>((resolve) =>
          opts.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        settled = true;
        return positive();
      },
    });
    const runner = runnerFor("vm", client, new StubRunner(), clock, () => true);
    const result = runner.probeLive?.(ref, { timeoutMs: 100 });
    clock.advance(100);
    expect(await result).toMatchObject({ ok: false });
    expect(seenSignal?.aborted).toBe(true);
    expect(settled).toBe(true);
    expect(clock.pendingTimers()).toBe(0);
  });

  test("caps the whole read at five seconds and rejects another attempt", async () => {
    const clock = new FakeClock();
    const budgets: number[] = [];
    const client = workerClient({
      exec: async (_machine, _argv, opts) => {
        budgets.push(opts.timeoutMs);
        return positive("b".repeat(64));
      },
    });
    const runner = runnerFor("vm", client, new StubRunner(), clock, () => true);
    // hygiene-allow real-deadline: the runner uses the injected FakeClock.
    expect(await runner.probeLive?.(ref, { timeoutMs: 50_000 })).toMatchObject({ ok: false });
    expect(budgets).toEqual([5_000]);
    expect(clock.pendingTimers()).toBe(0);
  });
});

test("HQ rejects an attempt replaced before or during a positive worker observation", async () => {
  for (const when of ["before", "during"]) {
    for (const change of ["hash", "resume", "exit"]) {
      const clock = new FakeClock(123);
      const opened = Store.open(join(tempDir(), "probe.db"), clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const store = opened.value;
      try {
        store.insertSession({
          session_id: ref.sessionId,
          name: ref.name,
          role: "tl",
          card_id: null,
          project: "p",
          machine: "vm",
          runtime: "remote",
          handle: ref.handle,
          cwd: "/unused",
          status: "running",
          started_at: 123,
          secret_hash: ref.attemptHash,
        });
        const replace = () => {
          if (change === "hash") store.setSessionSecretHash(ref.sessionId, "b".repeat(64));
          else if (change === "exit") store.recordSessionExit(ref.sessionId, "stop");
          else {
            store.recordSessionExit(ref.sessionId, "stop");
            clock.advance(1);
            store.markSessionResumed(ref.sessionId);
          }
        };
        let calls = 0;
        const client = workerClient({
          exec: async () => {
            calls++;
            if (when === "during") replace();
            return positive();
          },
        });
        const runner = runnerFor("vm", client, new StubRunner(), clock, (r) =>
          currentProbe(store, r, "vm"),
        );
        if (when === "before") replace();
        expect(await runner.probeLive?.(ref, { timeoutMs: 100 })).toMatchObject({ ok: false });
        expect(calls).toBe(when === "before" ? 0 : 1);
        expect(clock.pendingTimers()).toBe(0);
      } finally {
        store.close();
      }
    }
  }
});
