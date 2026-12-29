import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, refreshSessions } from "../../../src/sessions/lifecycle.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;

/** A running row whose process is gone; the machine booted at `bootAt`. */
async function refreshed(startedAt: number, bootAt: number | null) {
  const dir = tempDir("devd-machine-restarted-");
  const clock = new FakeClock(10 * HOUR);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const cwd = join(dir, "w");
  mkdirSync(cwd, { recursive: true });
  insertOpen(store, {
    session_id: "id-1",
    name: "eng:R-1",
    role: "engineer",
    card_id: "R-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: "id-1",
    cwd,
    status: "running",
    started_at: startedAt,
  });
  const runner = new StubRunner();
  runner.status_.set("id-1", "stopped");
  const deps: LifecycleDeps = {
    store,
    runner,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    bootMs: async () => bootAt,
  };
  const res = await refreshSessions(deps);
  expect(res.ok).toBe(true);
  const row = store.getSession("id-1");
  return {
    status: row?.status,
    reason: row?.exit_reason,
    restarted: store.eventsOfKind("session.machine-restarted").length,
  };
}

describe("machine restarted end reason", () => {
  test("a gone session with a boot after its last activity is marked restarted", async () => {
    expect(await refreshed(5 * HOUR, 8 * HOUR)).toEqual({
      status: "gone",
      reason: null,
      restarted: 1,
    });
  });
  test("a boot before the last activity leaves the reason as it was", async () => {
    expect(await refreshed(9 * HOUR, 8 * HOUR)).toEqual({
      status: "gone",
      reason: null,
      restarted: 0,
    });
  });
  test("an unknown boot time leaves the reason as it was", async () => {
    expect((await refreshed(5 * HOUR, null)).restarted).toBe(0);
  });
});
