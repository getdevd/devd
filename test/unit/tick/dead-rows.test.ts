import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type ExitReason, type NewSession, Store } from "../../../src/core/store.ts";
import { attentionOf } from "../../../src/sessions/attention.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { ScanReads, SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { remoteStartLock } from "../../../src/sessions/spawn.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { endDeadRows } from "../../../src/tick/dead-rows.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { buildConnection } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** What the fake machine says of every session on the next tick. */
type Mode = "pane-gone" | "stopped" | "live" | "unreachable" | "failed";

class Scripted extends StubRunner {
  mode: Mode = "live";
  readonly calls: string[][] = [];
  override async scan(sessions: readonly SessionRef[]): Promise<Result<ScanReads[], SessionError>> {
    this.calls.push(sessions.map((s) => s.sessionId));
    if (this.mode === "unreachable")
      return err({ kind: "status-failed", detail: "the machine cannot be reached" });
    return ok(
      sessions.map((s): ScanReads => {
        const sessionId = s.sessionId;
        switch (this.mode) {
          case "pane-gone":
            return {
              sessionId,
              status: ok("running"),
              pane: err({ kind: "pane-failed", detail: "no such pane", gone: true }),
            };
          case "stopped":
            return { sessionId, status: ok("stopped") };
          case "failed":
            return { sessionId, status: err({ kind: "status-failed", detail: "tmux failed" }) };
          default:
            return { sessionId, status: ok("running"), pane: ok("text") };
        }
      }),
    );
  }
}

type Role = NewSession["role"];

function rig() {
  const dir = tempDir();
  const clock = new FakeClock(1_700_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new Scripted();
  const life: LifecycleDeps = {
    store,
    clock,
    runner,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const none = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const nowhere = async () => {
    throw new Error("no worker");
  };
  const ctx: TickCtx = {
    config: {},
    tracker: fakeFactory({}).factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: none,
      raiseCap: none,
      spawn: none,
      worker: { live: nowhere, stopUnit: nowhere },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: none,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const add = (id: string, role: Role = "planner") =>
    store.insertSession({
      session_id: id,
      name: role === "engineer" ? "eng:C-1" : `${role}:${id}`,
      role,
      card_id: role === "engineer" ? "C-1" : null,
      project: role === "em" || role === "planner" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: clock.now() - 10_000,
    });
  const tick = async (mode: Mode) => {
    const mod = await import("../../../src/tick/dead-rows.ts").catch(() => null);
    expect(mod?.endDeadRows).toBeDefined();
    runner.mode = mode;
    clock.advance(60_000);
    await mod?.endDeadRows(ctx);
  };
  return { store, ctx, add, tick, runner, clock };
}

test("periodic recovery skips a live launcher and restores a legacy multi-repo receipt", async () => {
  const { store, ctx, clock, runner } = rig();
  const id = "11111111-1111-4111-8111-111111111111";
  store.insertSession({
    session_id: id,
    name: "eng:C-1",
    role: "engineer",
    card_id: "C-1",
    project: "p",
    machine: "worker",
    runtime: "remote",
    handle: "pending",
    cwd: "/app",
    status: "running",
    started_at: clock.now() - 10_000,
  });
  expect(
    store.setCardRepos("C-1", [
      { repo_key: "app", clone_root: "/app" },
      { repo_key: "lib", clone_root: "/lib" },
    ]).ok,
  ).toBe(true);
  let reads = 0;
  const calls = new TickCalls(clock);
  const tick = {
    ...ctx,
    seams: {
      ...ctx.seams,
      worker: calls.worker({
        ...ctx.seams.worker,
        async startReceipt(alias, request) {
          expect(alias).toBe("worker");
          expect(request).toMatchObject({ attempt: id, retire_if_absent: true });
          reads++;
          return ok({
            result: "already-running",
            session_id: id,
            name: "eng:C-1",
            handle: "live-unit",
            cwd: "/app/C-1",
            branch: "devd/C-1",
            secret_hash: "a".repeat(64),
            worktrees: [
              { repo_key: "app", path: "/app/C-1", branch: "devd/C-1", clone_root: "/app" },
              { repo_key: "lib", path: "/lib/C-1", branch: "devd/C-1", clone_root: "/lib" },
            ],
          });
        },
      }),
    },
  };
  const lock = await remoteStartLock(ctx.life, id);
  if (!lock.ok) throw new Error("could not take launch lock");
  try {
    await endDeadRows(tick);
    expect(reads).toBe(0);
  } finally {
    lock.value.release();
  }
  await endDeadRows(tick);
  expect(reads).toBe(1);
  expect(runner.calls).toEqual([]);
  expect(store.getSession(id)?.handle).toBe("live-unit");
  expect(store.worktreesOf("C-1", "worker").map((tree) => tree.clone_root)).toEqual([
    "/app",
    "/lib",
  ]);
  store.close();
});

describe("a running row whose process ended", () => {
  test("a gone pane on two ticks ends the row with no exit reason", async () => {
    const { store, add, tick } = rig();
    add("s1");
    await tick("pane-gone");
    expect(store.getSession("s1")?.status).toBe("running");
    await tick("pane-gone");
    const row = store.getSession("s1");
    expect(row?.status).toBe("gone");
    expect(row?.exit_reason).toBeNull();
  });

  test("a stopped status on two ticks ends the row; a stopped read then a live read does not", async () => {
    const { store, add, tick } = rig();
    add("s1");
    add("s2");
    await tick("stopped");
    expect(store.getSession("s1")?.status).toBe("running");
    await tick("stopped");
    expect(store.getSession("s1")?.status).toBe("gone");
    expect(store.getSession("s1")?.exit_reason).toBeNull();
    expect(store.getSession("s2")?.status).toBe("gone");

    const other = rig();
    other.add("s3");
    await other.tick("stopped");
    await other.tick("live");
    await other.tick("stopped");
    expect(other.store.getSession("s3")?.status).toBe("running");
    await other.tick("stopped");
    expect(other.store.getSession("s3")?.status).toBe("gone");
  });

  test("a gone read then a live read leaves the row running", async () => {
    const { store, add, tick } = rig();
    add("s1");
    await tick("pane-gone");
    await tick("live");
    expect(store.getSession("s1")?.status).toBe("running");
  });

  test("an unreachable machine or a failed read never ends a row", async () => {
    const modes: Mode[] = ["unreachable", "failed"];
    for (const mode of modes) {
      const { store, add, tick } = rig();
      add("s1");
      for (let i = 0; i < 3; i++) await tick(mode);
      expect(store.getSession("s1")?.status).toBe("running");
    }
  });

  test("a failed read between two gone reads voids the first", async () => {
    const { store, add, tick } = rig();
    add("s1");
    await tick("pane-gone");
    await tick("failed");
    await tick("pane-gone");
    expect(store.getSession("s1")?.status).toBe("running");
  });

  test("a gone read from before the row was resumed does not count", async () => {
    const { store, add, tick, clock } = rig();
    add("s1");
    await tick("pane-gone");
    store.recordSessionExit("s1", "stop");
    clock.advance(1_000);
    store.markSessionResumed("s1");
    await tick("pane-gone");
    expect(store.getSession("s1")?.status).toBe("running");
    await tick("pane-gone");
    expect(store.getSession("s1")?.status).toBe("gone");
  });

  const roles: Role[] = ["planner", "engineer", "tl", "em"];
  for (const role of roles) {
    test(`a ${role} row is ended the same way`, async () => {
      const { store, add, tick } = rig();
      add("s1", role);
      await tick("pane-gone");
      await tick("pane-gone");
      expect(store.getSession("s1")?.status).toBe("gone");
      expect(store.getSession("s1")?.exit_reason).toBeNull();
    });
  }
});

describe("a row that is not running", () => {
  const reasons: ExitReason[] = ["done", "blocked", "stop", "wall-time", "idle"];
  for (const reason of reasons) {
    test(`a gone row keeps exit reason ${reason}`, async () => {
      const { store, add, tick, runner } = rig();
      add("s1");
      store.recordSessionExit("s1", reason);
      const exits = store.eventsOfKind("session.exit").length;
      const modes: Mode[] = ["pane-gone", "pane-gone", "stopped", "stopped"];
      for (const mode of modes) await tick(mode);
      expect(store.getSession("s1")?.status).toBe("gone");
      expect(store.getSession("s1")?.exit_reason).toBe(reason);
      expect(store.eventsOfKind("session.exit").length).toBe(exits);
      expect(runner.calls).toEqual([]);
    });
  }
});

describe("an ended row", () => {
  test("gets no quiet or stall nag after it ends", async () => {
    const { store, ctx, add, tick } = rig();
    add("s1", "engineer");
    await tick("pane-gone");
    await tick("pane-gone");
    const row = store.getSession("s1");
    expect(row?.status).toBe("gone");

    const attention = attentionOf(
      {
        store_status: "gone",
        exit_reason: row?.exit_reason ?? null,
        status: { ok: false, error: "unreachable" },
        activity: null,
        idle: null,
        pane: null,
        unread_count: 0,
      },
      [],
    );
    expect(attention.attention).toBe("gone");

    const connection: Connection = {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    };
    const fake = new FakeTracker([
      { id: "s-todo", name: "Todo", type: "unstarted" },
      { id: "s-progress", name: "In Progress", type: "started" },
      { id: "s-done", name: "Done", type: "completed" },
    ]);
    fake.put("C-1", "In Progress");
    const { factory } = fakeFactory({ c: fake });
    const built = buildConnection({}, { name: "c", connection }, { K: "key" }, factory);
    if (!built.ok) throw new Error(built.error.kind);
    const { computeStall } = await import("../../../src/tick/stall.ts");
    const stall = await computeStall(ctx, "p", built.value);
    expect(stall?.blockers).toEqual([]);
  });
});
