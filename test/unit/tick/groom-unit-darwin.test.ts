import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { devdHome } from "../../../src/core/config.ts";
import * as unit from "../../../src/tick/groom-unit.ts";
import { groomRig } from "../../helpers/groom-rig.ts";

/** The new calls; a base without them fails these tests by assertion, not by import. */
function needDetached() {
  expect(unit.detachedGroomUnits).toBeDefined();
  return unit.detachedGroomUnits;
}
function needFor() {
  expect(unit.groomUnitsFor).toBeDefined();
  return unit.groomUnitsFor;
}

/** A detached form with a fake process table: `gone` ends a started process. */
async function darwinRig() {
  const w = await groomRig({ runUnits: false });
  const started: { cmd: readonly string[]; pid: number }[] = [];
  const dead = new Set<number>();
  const seams: unit.DetachedSeams = {
    spawn: (cmd) => {
      const pid = 1000 + started.length;
      started.push({ cmd, pid });
      return { pid, unref: () => {} };
    },
    startOf: (pid) => (dead.has(pid) ? null : `start-${pid}`),
    groupAlive: () => false,
    now: () => w.clock.now(),
  };
  const units = needDetached()(w.ctx.env, seams);
  Object.assign(w.ctx, { groomUnits: units });
  const groomRoot = join(devdHome(w.ctx.env), "groom");
  return { w, units, started, dead, groomRoot };
}

describe("the groom on macOS starts detached processes", () => {
  test("the detached form is ready on darwin and starts one piece of work for the next Backlog card", async () => {
    const { w, units, started } = await darwinRig();
    expect(units.platform).toBe("darwin");
    expect(unit.unitsReady(units)).toBe(true);
    await w.pass();
    expect(started).toHaveLength(1);
    const [first] = started;
    expect(first?.cmd.slice(0, 2)).toEqual(["devd", "groom-exec"]);
    expect(w.store.eventsOfKind("groom.state").length).toBeGreaterThan(0);
  });

  test("a second pass while the work is live starts nothing", async () => {
    const { w, started } = await darwinRig();
    await w.pass();
    await w.pass();
    await w.pass();
    expect(started).toHaveLength(1);
  });

  test("a gone process with no result is one failure after the grace period, then one more launch", async () => {
    const { w, started, dead, groomRoot } = await darwinRig();
    await w.pass();
    const dir = join(groomRoot, readdirSync(groomRoot)[0] ?? "none");
    expect(existsSync(dir)).toBe(true);
    dead.add(1000);
    // Inside the grace period nothing is judged.
    w.clock.advance(unit.CLAIM_GRACE_MS - 1_000);
    await w.pass();
    expect(existsSync(dir)).toBe(true);
    expect(started).toHaveLength(1);
    w.clock.advance(2_000);
    await w.pass();
    expect(existsSync(dir)).toBe(false);
    expect(
      (await import("../../../src/tick/groom-state.ts")).readGroom(w.store, "p")?.failures,
    ).toBe(1);
    await w.pass();
    expect(started).toHaveLength(2);
    await w.pass();
    expect(started).toHaveLength(2);
  });

  /** One launched unit over a fake process table; the group has `members`. */
  async function oneUnit(table: {
    startOf: (pid: number) => string | null;
    groupAlive: () => boolean;
  }) {
    const killed: number[] = [];
    const clock = { t: 0 };
    const w = await groomRig({ runUnits: false });
    const units = needDetached()(w.ctx.env, {
      spawn: () => ({ pid: 7, unref: () => {} }),
      ...table,
      killGroup: (pgid) => killed.push(pgid),
      now: () => clock.t,
    });
    const dir = join(devdHome(w.ctx.env), "groom", "devd-groom-x");
    mkdirSync(dir, { recursive: true });
    const args = ["--property=RuntimeMaxSec=5", "devd", "groom-exec", dir];
    expect(units.launch({ unit: "devd-groom-x", args, env: {}, cwd: dir })).toBe(true);
    return { units, killed, clock };
  }

  test("a process over its time limit has its whole group killed and is dead once the group is gone", async () => {
    let gone = false;
    const { units, killed, clock } = await oneUnit({
      startOf: () => (gone ? null : "t0"),
      groupAlive: () => !gone,
    });
    clock.t = 5_000;
    expect(units.active("devd-groom-x")).toBe("live");
    clock.t = 5_001;
    // The kill has not taken effect: the unit is not reported dead.
    expect(units.active("devd-groom-x")).toBe("unknown");
    expect(killed).toEqual([7]);
    gone = true;
    expect(units.active("devd-groom-x")).toBe("dead");
  });

  test("a pid that another process now holds is not the unit", async () => {
    let start = "t0";
    const { units, killed, clock } = await oneUnit({
      startOf: () => start,
      groupAlive: () => false,
    });
    expect(units.active("devd-groom-x")).toBe("live");
    start = "t9";
    expect(units.active("devd-groom-x")).toBe("dead");
    // Over its limit, the other process is not signalled either.
    clock.t = 99_000;
    expect(units.active("devd-groom-x")).toBe("dead");
    expect(killed).toEqual([]);
  });

  test("a unit whose leader ended is live while a member of its group runs", async () => {
    let leader: string | null = "t0";
    const { units } = await oneUnit({ startOf: () => leader, groupAlive: () => true });
    leader = null;
    expect(units.active("devd-groom-x")).toBe("live");
  });

  test("a pid held by another leader of its own group is not the unit and is not signalled", async () => {
    let leader: string | null = "t0";
    const { units, killed, clock } = await oneUnit({
      startOf: () => leader,
      groupAlive: () => true,
    });
    leader = "t9";
    expect(units.active("devd-groom-x")).toBe("dead");
    clock.t = 99_000;
    expect(units.active("devd-groom-x")).toBe("dead");
    expect(killed).toEqual([]);
  });

  test("a launch whose process start time cannot be read fails and kills the group", async () => {
    const killed: number[] = [];
    const w = await groomRig({ runUnits: false });
    const units = needDetached()(w.ctx.env, {
      spawn: () => ({ pid: 7, unref: () => {} }),
      startOf: () => null,
      groupAlive: () => false,
      killGroup: (pgid) => killed.push(pgid),
    });
    const dir = join(devdHome(w.ctx.env), "groom", "devd-groom-y");
    mkdirSync(dir, { recursive: true });
    const args = ["devd", "groom-exec", dir];
    expect(units.launch({ unit: "devd-groom-y", args, env: {}, cwd: dir })).toBe(false);
    expect(killed).toEqual([7]);
    expect(existsSync(join(dir, "pid.json"))).toBe(false);
  });

  test("the platform picks the form", () => {
    expect(needFor()({ DEVD_GROOM_PLATFORM: "darwin" }).form).toBe("detached");
    expect(needFor()({ DEVD_GROOM_PLATFORM: "linux" })).toBe(unit.realGroomUnits);
  });
});
