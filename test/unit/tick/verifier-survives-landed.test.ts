/** Landed verifiers keep their checkout, but idle ones release their worker slot. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type {
  PaneReading,
  SessionError,
  SessionRef,
  SessionStatus,
  SessionTarget,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { refusal } from "../../../src/sessions/spawn.ts";
import { nudgeIdleEngineer, stopFinished, stopIdleEngineer } from "../../../src/tick/finish.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A runner whose panes show no tool running. */
class Quiet extends StubRunner {
  tool: boolean | null = false;
  failStop = false;
  absent = false;
  override async status(ref: SessionRef): Promise<Result<SessionStatus, SessionError>> {
    return this.absent
      ? err({ kind: "status-failed", detail: "unknown session", unknown: true })
      : super.status(ref);
  }
  override async activity(): Promise<Result<PaneReading, SessionError>> {
    return ok({ quiet_s: 600, tool_running: this.tool });
  }
  override async stop(ref: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    return this.failStop ? err({ kind: "stop-failed", detail: "not stopped" }) : super.stop(ref);
  }
  override async pane(): Promise<Result<string, SessionError>> {
    return ok("last line\n");
  }
}

const NOW = 1_800_000_000_000;
const COMMIT = "b3c007eddc95f5d3a5d3fee9c5d1f545606ed6c9";
const SID = "9be4f037-f8b6-40f1-906d-6e1201d9d5ce";
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world() {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "sentinel-linear-key\n");
  const machines: NonNullable<Config["machines"]> = { hq: { slots: 4 } };
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    linear: { key_file: keyFile },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const runner = new Quiet();
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const none = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const ctx: TickCtx = {
    config,
    tracker: fakeFactory({ c: fake }).factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: none,
      raiseCap: none,
      spawn: none,
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: none,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const id = CardId.parse("A-1");
  store.recordMerge({ card_id: id, repo: "/r", merge_time: NOW - 1, card_class: "1-3" });
  store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  store.recordLanding(id, COMMIT);
  store.recordPmvVerdict(
    {
      card_id: id,
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    USAGE,
  );
  fake.put("A-1", "Done");
  /** A running session of the card, idle past the threshold; a verifier when asked. */
  const session = (sid: string, verifier: boolean, machine = "hq") => {
    insertOpen(store, {
      session_id: sid,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine,
      runtime: "fake",
      handle: sid,
      cwd: join(dir, "wt"),
      status: "running",
      started_at: NOW - 10_000,
      ...(verifier ? { verifier: true } : {}),
    });
    runner.status_.set(sid, "running");
    return {
      card_id: "A-1",
      machine: "hq",
      state: "running",
      attention: "ok",
      idle_s: 600,
      tool_running: false,
    };
  };
  return { ctx, store, runner, session };
}

describe("a verifier of a landed card", () => {
  test("worker-proven absence is not a confirmed idle stop and never pauses verification", async () => {
    const w = world();
    w.session(SID, true, "worker");
    w.store.appendEvent("verify.started", { card: "A-1", session: SID, seq: 1, commit: COMMIT });
    for (let count = 0; count < 2; count++) {
      w.store.setIdleSince(SID, NOW);
      w.store.takeNudge(SID, ["eng:A-1", SID], 2);
    }
    w.store.setIdleSince(SID, NOW - 600_000);
    w.runner.absent = true;
    w.runner.machineSessions = async () => ok([]);
    await stopIdleEngineer(w.ctx, "p");
    expect(w.store.getSession(SID)?.status).toBe("gone");
    expect(w.runner.stops).toEqual([]);
    expect(w.store.cardEventsOfKind("A-1", "verify.idle-paused")).toEqual([]);
  });

  test("the landed-card stop leaves a running verifier alone", async () => {
    const w = world();
    const row = w.session(SID, true);
    await stopFinished(w.ctx, "p", [row]);
    expect(w.runner.stops).toEqual([]);
    // The handoff records one skip, never a stop.
    expect(w.store.eventsOfKind("tick.act").map((e) => e.data.action)).toEqual(["skip"]);
    expect(w.store.getSession(SID)?.status).toBe("running");
  });

  test("two idle reminders stop a verifier and persist its landing pause", async () => {
    const w = world();
    w.session(SID, true);
    w.store.appendEvent("verify.started", { card: "A-1", session: SID, seq: 1, commit: COMMIT });
    for (let i = 0; i < 2; i++) {
      w.store.setIdleSince(SID, NOW - 600_000);
      await nudgeIdleEngineer(w.ctx, "p");
      expect(w.store.getSession(SID)?.nudges_in_attempt).toBe(i + 1);
      w.store.ackMessages(
        w.store.pendingMessages(["eng:A-1", SID]).map((m) => m.id),
        ["eng:A-1", SID],
      );
    }
    w.store.setIdleSince(SID, NOW - 600_000);
    await nudgeIdleEngineer(w.ctx, "p");
    await stopIdleEngineer(w.ctx, "p");
    expect(w.runner.stops).toEqual([SID]);
    expect(w.store.getSession(SID)).toMatchObject({ status: "gone", exit_reason: "idle" });
    expect(w.store.cardEventsOfKind("A-1", "verify.idle-paused").map((e) => e.data)).toEqual([
      expect.objectContaining({ seq: 1, commit: COMMIT, reminders: 2, session: SID }),
    ]);
  });

  test.each(["wait", "tool", "unknown", "ask", "message", "stop failure"])(
    "%s prevents an idle verifier pause",
    async (guard) => {
      const w = world();
      w.session(SID, true);
      w.store.appendEvent("verify.started", { card: "A-1", session: SID, seq: 1, commit: COMMIT });
      for (let i = 0; i < 2; i++) {
        w.store.setIdleSince(SID, NOW);
        w.store.takeNudge(SID, ["eng:A-1", SID], 2);
      }
      w.store.setIdleSince(SID, NOW - 600_000);
      if (guard === "wait") w.store.setWait(SID, "service recovery", 30);
      if (guard === "tool") w.runner.tool = true;
      if (guard === "unknown") w.runner.tool = null;
      if (guard === "ask")
        w.store.addMessage({
          kind: "session-ask",
          type: "ask",
          from: "eng:A-1",
          to: "tl:p",
          text: "help?",
        });
      if (guard === "message")
        w.store.addMessage({
          kind: "session-tell",
          type: "message",
          from: "tl:p",
          to: "eng:A-1",
          text: "continue",
        });
      if (guard === "stop failure") w.runner.failStop = true;
      await stopIdleEngineer(w.ctx, "p");
      expect(w.store.getSession(SID)?.status).toBe("running");
      expect(w.store.cardEventsOfKind("A-1", "verify.idle-paused")).toEqual([]);
    },
  );

  test("a builder waiting for pending verification keeps its slot", async () => {
    const w = world();
    w.store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "T",
      description:
        "## Acceptance criteria\n\nC1 | kind: e2e | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Verify deployment.",
      saved_at: NOW,
    });
    w.store.recordLanding(CardId.parse("A-1"), "c".repeat(40));
    w.session(SID, false);
    w.store.setIdleSince(SID, NOW - 600_000);
    await nudgeIdleEngineer(w.ctx, "p");
    expect(w.store.getSession(SID)?.nudges_in_attempt).toBe(0);
    for (let i = 0; i < 2; i++) {
      w.store.setIdleSince(SID, NOW);
      w.store.takeNudge(SID, ["eng:A-1", SID], 2);
    }
    w.store.setIdleSince(SID, NOW - 600_000);
    await stopIdleEngineer(w.ctx, "p");
    expect(w.runner.stops).toEqual([]);
  });

  test("control: both rules still stop a builder", async () => {
    const a = world();
    await stopFinished(a.ctx, "p", [a.session(SID, false)]);
    expect(a.runner.stops).toEqual([SID]);
    const b = world();
    b.session(SID, false);
    for (let i = 0; i < 2; i++) {
      b.store.setIdleSince(SID, NOW);
      b.store.takeNudge(SID, ["eng:A-1", SID], 2);
    }
    b.store.setIdleSince(SID, NOW - 600_000);
    // The idle-limit rule owns an Engineer by default; its limit off leaves rule 1c.
    const off = { ...b.ctx, config: { ...b.ctx.config, watchdog: { idle_minutes: 0 } } };
    await stopIdleEngineer(off, "p");
    expect(b.runner.stops).toEqual([SID]);
  });
});

describe("spawn refusal with a running builder", () => {
  const builder: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };
  const verifier: SessionTarget = { role: "engineer", card: LinearId.parse("A-1"), verifier: true };

  test("a verifier spawn is accepted; a second builder spawn is refused", () => {
    const w = world();
    w.session(SID, false);
    const live = w.store.liveSessions();
    expect(refusal(verifier, live)).toBeNull();
    expect(refusal(builder, live)?.code).toBe("engineer-running");
  });
});
