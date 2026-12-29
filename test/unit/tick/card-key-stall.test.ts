import { expect, test } from "bun:test";
import { err, ok } from "../../../src/core/result.ts";
import type { PaneReading, SessionError } from "../../../src/sessions/runner.ts";
import { nudgeIdleEngineer, stopIdleEngineer } from "../../../src/tick/finish.ts";
import { spendRig } from "../../helpers/spend-rig.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";

const A = "lower-workspace_AGX-4";
const B = "acme-ai_AGX-4";
const IDLE_S = 300;

class Quiet extends StubRunner {
  override async activity() {
    const reading: PaneReading = { tool_running: false, quiet_s: 999 };
    return ok(reading);
  }
  override async pane() {
    return err<SessionError>({ kind: "pane-failed", detail: "not used" });
  }
}

/** Two Engineers of two cards that share the bare id AGX-4; only A has been silent past the limit. */
function twoSameIdCards() {
  const r = spendRig({ watchdog: { idle_minutes: 0 } });
  const runner = new Quiet();
  const a = r.session(`eng:${A}`, "engineer", A);
  const b = r.session(`eng:${B}`, "engineer", B);
  runner.status_.set(a, "running");
  runner.status_.set(b, "running");
  const now = r.clock.now();
  r.store.setIdleSince(a, now - (IDLE_S + 1) * 1000);
  r.store.setIdleSince(b, now - 10 * 1000);
  const ctx = () => {
    const c = r.ctx();
    return { ...c, life: { ...c.life, runner } };
  };
  return { ...r, runner, a, b, ctx };
}

test("the stall nudge goes to the Engineer of the card that is silent and to no other", async () => {
  const r = twoSameIdCards();
  await nudgeIdleEngineer(r.ctx(), "p");
  expect(r.store.pendingMessages([`eng:${A}`])).toHaveLength(1);
  expect(r.store.pendingMessages([`eng:${B}`])).toHaveLength(0);
  expect(r.store.pendingMessages(["eng:AGX-4"])).toHaveLength(0);
});

test("the idle stop ends only the Engineer of the card that is past its nudges", async () => {
  const r = twoSameIdCards();
  for (const id of [r.a, r.b]) {
    r.store.takeNudge(id, [id], 2);
    r.store.takeNudge(id, [id], 2);
  }
  r.store.setIdleSince(r.a, r.clock.now() - (IDLE_S + 1) * 1000);
  r.store.setIdleSince(r.b, r.clock.now() - 10 * 1000);
  await stopIdleEngineer(r.ctx(), "p");
  expect(r.runner.stops).toEqual([r.a]);
  expect(r.store.getSession(r.a)?.status).toBe("gone");
  expect(r.store.getSession(r.b)?.status).toBe("running");
});
