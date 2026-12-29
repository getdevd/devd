import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { PENDING_ROW_RUNTIME, Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { ScanReads, SessionRef } from "../../../src/sessions/runner.ts";
import { endDeadRows } from "../../../src/tick/dead-rows.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MINUTE = 60_000;
const ID = "00000000-0000-4000-8000-0000000000f1";

/** A runner that has no unit for the pending row: its status read fails, so a read gives no answer. */
class NoUnit extends StubRunner {
  override async scan(sessions: readonly SessionRef[]) {
    return ok(
      sessions.map((s): ScanReads => {
        if (s.handle === "real-handle")
          return { sessionId: s.sessionId, status: ok("running"), pane: ok("text") };
        return {
          sessionId: s.sessionId,
          status: err({ kind: "status-failed", detail: "no unit" }),
        };
      }),
    );
  }
}

function rig(ageMs: number, runtime: string, handle: string) {
  const clock = new FakeClock(1_700_000_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new NoUnit(),
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  const none = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const nowhere = async () => {
    throw new Error("no worker");
  };
  store.insertSession({
    session_id: ID,
    name: "eng:P-1",
    role: "engineer",
    card_id: "P-1",
    project: "p",
    machine: "hq",
    runtime,
    handle,
    cwd: "/w",
    status: "running",
    started_at: clock.now() - ageMs,
  });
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
  return { store, ctx };
}

test("a pending row started 6 minutes ago is gone after one pass", async () => {
  const r = rig(6 * MINUTE, PENDING_ROW_RUNTIME, "pending");
  await endDeadRows(r.ctx);
  expect(r.store.getSession(ID)?.status).toBe("gone");
});

test("a pending row started 2 minutes ago stays running", async () => {
  const r = rig(2 * MINUTE, PENDING_ROW_RUNTIME, "pending");
  await endDeadRows(r.ctx);
  expect(r.store.getSession(ID)?.status).toBe("running");
});

test("a row with a real handle is not changed by the pending rule", async () => {
  const r = rig(6 * MINUTE, "claude", "real-handle");
  await endDeadRows(r.ctx);
  expect(r.store.getSession(ID)?.status).toBe("running");
});

test("a pending row past the grace is gone even when the scan call fails", async () => {
  const r = rig(6 * MINUTE, PENDING_ROW_RUNTIME, "pending");
  r.ctx.life.runner.scan = async () => err({ kind: "status-failed", detail: "scan failed" });
  await endDeadRows(r.ctx);
  expect(r.store.getSession(ID)?.status).toBe("gone");
});
