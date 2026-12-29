import { describe, expect, test } from "bun:test";
import type { Clock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { refOf } from "../../../src/sessions/ref.ts";
import type { SessionError, SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { TICK_STOP_WAIT_MS, TickCalls } from "../../../src/tick/calls.ts";
import { stopContextLimit } from "../../../src/tick/context-limit.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { HOUR, MIN, SPEND_NOW, spendRig } from "../../helpers/spend-rig.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";

const STOP_MS = 2_000;

/** A worker runner whose stop takes `STOP_MS` and then lands, or fails. */
class SlowRunner extends StubRunner {
  fail = false;
  readonly clock: Clock;
  constructor(clock: Clock) {
    super();
    this.clock = clock;
  }
  override async stop(s: SessionRef) {
    await this.clock.sleep(STOP_MS);
    if (this.fail) return err<SessionError>({ kind: "stop-failed", detail: "boom" });
    return super.stop(s);
  }
}

function rig() {
  const r = spendRig({
    engineer: { max_context_tokens: 400_000 },
    machines: { hq: { slots: 1 }, w1: { slots: 1, ssh: { host: "w1", user: "u", key: "/k" } } },
  });
  const worker = new SlowRunner(r.clock);
  const specs: SessionSpec[] = [];
  const resume = worker.resume.bind(worker);
  worker.resume = async (s: SessionRef, spec?: SessionSpec) => {
    if (spec !== undefined) specs.push(spec);
    return resume(s);
  };
  const id = "00000000-0000-4000-8000-0000000000aa";
  r.store.insertSession(
    {
      session_id: id,
      name: "eng:C-1",
      role: "engineer",
      card_id: "C-1",
      project: "p",
      machine: "w1",
      runtime: "fake",
      handle: id,
      cwd: r.home,
      status: "running",
      started_at: SPEND_NOW - 10 * HOUR,
    },
    { at: SPEND_NOW - 10 * HOUR },
  );
  worker.status_.set(id, "running");
  worker.activity = async () => ok({ quiet_s: 60, tool_running: false });
  r.store.recordSegmentMessages(id, [
    {
      id: "big",
      model: "m-lo",
      tool: "claude",
      cli_version: "1",
      at: SPEND_NOW - MIN,
      usage: {
        input_tokens: 0,
        cache_read_tokens: 450_000,
        cache_creation_tokens: 0,
        output_tokens: 0,
      },
    },
  ]);
  const calls = new TickCalls(r.clock);
  const ctx = (): TickCtx => {
    const base = r.ctx();
    return {
      ...base,
      calls,
      life: calls.life({
        ...base.life,
        runnerFor: () => worker,
        machines: base.config.machines,
      }),
    };
  };
  /** Runs `work` while the fake clock moves on in steps, so a slow stop and a detach both fall due. */
  async function drive<T>(work: Promise<T>): Promise<T> {
    let done = false;
    const watched = work.finally(() => {
      done = true;
    });
    for (let i = 0; i < 100 && !done; i++) {
      r.clock.advance(100);
      for (let j = 0; j < 50; j++) await Promise.resolve();
    }
    return watched;
  }
  return { ...r, worker, specs, id, ctx, calls, drive };
}

describe("the context-limit stop waits for a slow worker stop", () => {
  test("one pass writes the event and starts a new conversation", async () => {
    const r = rig();
    await r.drive(stopContextLimit(r.ctx(), "p"));
    expect(r.worker.stops).toEqual([r.id]);
    expect(r.store.eventsOfKind("engineer.context-limit")).toHaveLength(1);
    expect(r.specs).toHaveLength(1);
    expect(r.specs[0]?.newConversationId).not.toBe(r.id);
    expect(r.store.eventsOfKind("engineer.context-restart")).toHaveLength(1);
  });

  test("a failed slow stop records the error and skips the restart", async () => {
    const r = rig();
    r.worker.fail = true;
    await r.drive(stopContextLimit(r.ctx(), "p"));
    expect(r.store.eventsOfKind("engineer.context-limit")).toHaveLength(0);
    expect(r.specs).toHaveLength(0);
    const errors = r.store.eventsOfKind("tick.error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data.card).toBe("C-1");
    expect(String(errors[0]?.data.error)).toContain("stop failed:");
  });

  test("the phase-handoff stop waits too", async () => {
    const r = rig();
    const path = `${r.home}/notes.md`;
    await Bun.write(path, "notes");
    r.store.appendEvent("engineer.phase-handoff-ready", {
      card: "C-1",
      session: r.id,
      conversation: r.id,
      path,
    });
    // The context is under the limit for this test: only the handoff acts.
    const quiet = {
      ...r.ctx(),
      config: { ...r.ctx().config, engineer: { max_context_tokens: 0 } },
    };
    await r.drive(stopContextLimit(quiet, "p"));
    expect(r.store.eventsOfKind("engineer.phase-handoff")).toHaveLength(1);
  });

  test("a stop of another rule still detaches after TICK_STOP_WAIT_MS", async () => {
    const r = rig();
    const row = r.store.getSession(r.id);
    if (row === null) throw new Error("no row");
    const res = await r.drive(
      r
        .ctx()
        .life.runnerFor?.("w1")
        .stop(refOf(row))
        .catch((e) => e) ?? Promise.resolve(null),
    );
    expect(res).toBeInstanceOf(Error);
    expect(res instanceof Error ? res.message : "").toContain(
      `no answer within ${TICK_STOP_WAIT_MS / 1000} s`,
    );
  });
});
