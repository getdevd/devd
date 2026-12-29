/** The health state of each worker: one repair for each reason, then one owner need. */
import { expect, test } from "bun:test";
import { closeOwnerNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { ok } from "../../../src/core/result.ts";
import { OUTAGE_REPORT_AFTER_MS } from "../../../src/machines/outage.ts";
import { placeEngineer } from "../../../src/sessions/place.ts";
import { TickCallError } from "../../../src/tick/calls.ts";
import { workerRoom } from "../../../src/tick/finish.ts";
import { startMachines } from "../../../src/tick/job-gate.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

type Answer = "ok" | "old-version" | "no-answer";

// The new modules are loaded here and asserted, so a base without them fails by assertion.
const health = await import("../../../src/machines/health.ts").catch(() => null);
const step = await import("../../../src/tick/machine-health.ts").catch(() => null);
const place = await import("../../../src/sessions/place.ts");
const spawn = await import("../../../src/sessions/spawn.ts");

function loaded<T>(value: T | null | undefined, what: string): T {
  expect(value !== null && value !== undefined).toBe(true);
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
}
const healthOf = (...a: Parameters<NonNullable<typeof health>["healthOf"]>) =>
  loaded(health, "machines/health").healthOf(...a);
const unhealthyMachines = (...a: Parameters<NonNullable<typeof health>["unhealthyMachines"]>) =>
  loaded(health, "machines/health").unhealthyMachines(...a);
const unhealthyOf = (...a: Parameters<typeof place.unhealthyOf>) =>
  loaded(place.unhealthyOf, "unhealthyOf")(...a);
const machineHealth = (...a: Parameters<NonNullable<typeof step>["machineHealth"]>) =>
  loaded(step, "tick/machine-health").machineHealth(...a);
const syncStale = (...a: Parameters<typeof spawn.syncStale>) =>
  loaded(spawn.syncStale, "syncStale")(...a);

function rig() {
  const w = world(C1, null, undefined, { card: "A-1", project: "p" });
  const machines = {
    hq: { slots: 4 },
    good: { slots: 2, repos: { p: ["/r/good"] } },
    bad: { slots: 2, repos: { p: ["/r/bad"] } },
  };
  Object.assign(w.ctx.config, { machines, maxEngineers: 8 });
  Object.assign(w.ctx.life, { machines });
  const answers: Record<string, Answer> = { good: "ok", bad: "ok", hq: "no-answer" };
  const probed: string[] = [];
  Object.assign(w.ctx.seams.worker, {
    probe: async (alias: string) => {
      probed.push(alias);
      return answers[alias] ?? "no-answer";
    },
  });
  const tick = () => machineHealth(w.ctx, "p");
  const ticks = async (n: number) => {
    for (let i = 0; i < n; i++) await tick();
  };
  const needs = () => unmetOwnerNeeds(w.store).filter((n) => n.card === "machine-health");
  const repairs = () => w.runner.detached.filter((a) => a[1] === "repair");
  const events = (kind: string) => w.store.eventsOfKind(kind);
  /** What `devd machine repair` stores when it ends. */
  const endRepair = (alias: string, data: Record<string, boolean | string>) => {
    const h = healthOf(w.store, alias);
    w.store.appendEvent("machine.repair", {
      machine: alias,
      incident: h.incident,
      reason: h.reason,
      phase: "end",
      ...data,
    });
  };
  const disk = (alias: string, critical: boolean) =>
    w.store.appendEvent("machine.disk-read", {
      machine: alias,
      percent: critical ? 95 : 40,
      available_bytes: null,
      critical,
    });
  const state = (alias: string) => `${healthOf(w.store, alias).state}`;
  return { w, answers, probed, tick, ticks, needs, repairs, events, endRepair, disk, state };
}

const AFTER_REPAIR_LIMIT = 15 * 60_000;

test("a healthy worker with Engineers and a high load stays ok and is offered", async () => {
  const t = rig();
  t.w.store.appendEvent("machine.load-read", { machine: "good", load1: 99, cores: 4 });
  t.w.store.insertSession({
    session_id: "s1",
    name: "eng:A-2",
    role: "engineer",
    card_id: "A-2",
    project: "p",
    machine: "good",
    runtime: "fake",
    handle: "h",
    cwd: "/r/good",
    status: "running",
    started_at: 1,
  });
  await t.ticks(5);
  expect(t.events("machine.health")).toHaveLength(0);
  expect(t.repairs()).toHaveLength(0);
  expect(t.needs()).toHaveLength(0);
  const placed = placeEngineer({
    machines: t.w.ctx.config.machines,
    project: "p",
    running: t.w.store.runningSessions(),
    reachable: new Set(["good"]),
    excludeHq: true,
    unhealthy: unhealthyOf(t.w.store, t.w.ctx.config.machines),
  });
  expect(placed.ok).toBe(true);
});

test("HQ is never judged and a stopped worker is not read", async () => {
  const t = rig();
  t.w.store.setMachinePower({ machine: "bad", state: "stopped", changed_at: 0, idle_polls: 0 });
  await t.ticks(3);
  expect(new Set(t.probed)).toEqual(new Set(["good"]));
  expect(t.events("machine.health")).toHaveLength(0);
});

test("an old version gets exactly one repair and no new work while it is bad", async () => {
  const t = rig();
  t.answers.bad = "old-version";
  await t.ticks(6);
  expect(t.state("bad")).toBe("repairing");
  expect(t.repairs()).toEqual([["machine", "repair", "bad"]]);
  expect(t.events("machine.repair")).toHaveLength(1);
  expect(t.needs()).toHaveLength(0);
  const unhealthy = unhealthyOf(t.w.store, t.w.ctx.config.machines);
  const place = (machines: string[]) =>
    placeEngineer({
      machines: Object.fromEntries(
        machines.map((m) => [m, t.w.ctx.config.machines?.[m] ?? { slots: 1 }]),
      ),
      project: "p",
      running: [],
      reachable: new Set(machines),
      excludeHq: true,
      unhealthy,
    });
  const refused = place(["bad"]);
  expect(refused.ok).toBe(false);
  expect(refused.ok ? "" : refused.error).toContain("bad: health is repairing (old-version)");
  expect(place(["good", "bad"]).ok).toBe(true);
  // A verifier, a tester and a moved resume start on the machines that this list gives.
  expect(startMachines(t.w.ctx, "p", "A-1")).toEqual(["good"]);
  // The free-slot count leaves the slots of the worker out.
  expect(workerRoom(t.w.ctx, "p").room).toBe(2);
  expect(workerRoom(t.w.ctx, "p").free).toEqual(["good"]);
  t.w.store.setMachinePower({ machine: "good", state: "stopped", changed_at: 0, idle_polls: 0 });
  expect(workerRoom(t.w.ctx, "p").room).toBe(0);
});

test("a repair that fixes the worker ends the incident with no owner need", async () => {
  const t = rig();
  t.answers.bad = "old-version";
  await t.ticks(2);
  t.endRepair("bad", { ok: true, detail: "installed" });
  t.answers.bad = "ok";
  await t.ticks(3);
  expect(t.state("bad")).toBe("ok");
  expect(t.needs()).toHaveLength(0);
  expect(t.repairs()).toHaveLength(1);
});

test("a repair that does not fix it breaks the worker with one need, also after a close", async () => {
  const t = rig();
  t.answers.bad = "old-version";
  await t.ticks(2);
  t.endRepair("bad", { ok: true, detail: "installed" });
  await t.ticks(4);
  expect(t.state("bad")).toBe("broken");
  expect(t.needs()).toHaveLength(1);
  expect(t.needs()[0]?.kind).toBe("human-action");
  expect(t.needs()[0]?.resource).toContain("bad");
  expect(t.needs()[0]?.what).toContain("Worker bad is broken");
  closeOwnerNeed(t.w.store, t.needs()[0]?.id ?? 0, "owner", "by hand");
  await t.ticks(4);
  expect(t.needs()).toHaveLength(0);
  expect(t.events("machine.repair").filter((e) => e.data.phase === "start")).toHaveLength(1);
  expect(t.repairs()).toHaveLength(1);
  // The worker answers well again: the incident ends, and the next one gets one new repair.
  t.answers.bad = "ok";
  await t.tick();
  expect(t.state("bad")).toBe("ok");
  t.answers.bad = "old-version";
  await t.ticks(3);
  expect(t.repairs()).toHaveLength(2);
  expect(t.state("bad")).toBe("repairing");
});

test("a critical disk with the same reading before and after still breaks the worker", async () => {
  const t = rig();
  t.disk("bad", true);
  const reads = t.events("machine.disk-read").length;
  await t.ticks(2);
  expect(t.state("bad")).toBe("repairing");
  expect(healthOf(t.w.store, "bad").reason).toBe("disk-critical");
  expect(t.repairs()).toHaveLength(1);
  // The repair read the same critical value: it writes no new reading, and says so.
  t.endRepair("bad", { ok: true, detail: "exit 0", still_critical: true });
  await t.ticks(4);
  expect(t.events("machine.disk-read")).toHaveLength(reads);
  expect(t.state("bad")).toBe("broken");
  expect(t.needs()).toHaveLength(1);
  expect(t.repairs()).toHaveLength(1);
  expect(
    placeEngineer({
      machines: { bad: { slots: 1, repos: { p: ["/r/bad"] } } },
      project: "p",
      running: [],
      reachable: new Set(["bad"]),
      unhealthy: unhealthyMachines(t.w.store, ["bad"]),
    }).ok,
  ).toBe(false);
  // A reading that is not critical ends the incident and closes the need.
  t.disk("bad", false);
  await t.tick();
  expect(t.state("bad")).toBe("ok");
  expect(t.needs()).toHaveLength(0);
});

test("a repair with no result is broken at 15 minutes, with one need and no second repair", async () => {
  const t = rig();
  t.answers.bad = "old-version";
  await t.ticks(2);
  t.w.clock.advance(AFTER_REPAIR_LIMIT - 1);
  await t.tick();
  expect(t.state("bad")).toBe("repairing");
  t.w.clock.advance(1);
  await t.ticks(4);
  expect(t.state("bad")).toBe("broken");
  expect(t.needs()).toHaveLength(1);
  expect(t.repairs()).toHaveLength(1);
});

test("a crash between the stored start and the repair gives no second repair", async () => {
  const t = rig();
  t.answers.bad = "old-version";
  t.w.store.appendEvent("machine.health", {
    machine: "bad",
    state: "repairing",
    reason: "old-version",
    incident: 1,
    since: null,
    need: null,
  });
  t.w.store.appendEvent("machine.repair", {
    machine: "bad",
    incident: 1,
    reason: "old-version",
    phase: "start",
  });
  await t.ticks(3);
  expect(t.repairs()).toHaveLength(0);
  expect(t.state("bad")).toBe("repairing");
});

test("a silent worker is repairing at once and broken after 15 minutes, with no repair", async () => {
  const t = rig();
  t.answers.bad = "no-answer";
  await t.tick();
  expect(t.state("bad")).toBe("repairing");
  t.w.clock.advance(OUTAGE_REPORT_AFTER_MS - 1);
  await t.ticks(2);
  expect(t.state("bad")).toBe("repairing");
  t.w.clock.advance(1);
  await t.ticks(3);
  expect(t.state("bad")).toBe("broken");
  expect(t.needs()).toHaveLength(1);
  expect(t.repairs()).toHaveLength(0);
  expect(t.events("machine.repair")).toHaveLength(0);
  t.answers.bad = "ok";
  await t.tick();
  expect(t.state("bad")).toBe("ok");
  expect(t.needs()).toHaveLength(0);
});

test("a stopped worker ends a no-answer incident and keeps a disk one", async () => {
  const t = rig();
  t.answers.bad = "no-answer";
  await t.tick();
  t.w.store.setMachinePower({ machine: "bad", state: "stopped", changed_at: 0, idle_polls: 0 });
  await t.tick();
  expect(t.state("bad")).toBe("ok");
  t.w.store.setMachinePower({ machine: "bad", state: "running", changed_at: 0, idle_polls: 0 });
  t.answers.bad = "ok";
  t.disk("bad", true);
  await t.ticks(2);
  t.w.store.setMachinePower({ machine: "bad", state: "stopped", changed_at: 0, idle_polls: 0 });
  await t.ticks(2);
  expect(t.state("bad")).toBe("repairing");
});

test("sessions on a broken worker keep their rows", async () => {
  const t = rig();
  t.w.store.insertSession({
    session_id: "s1",
    name: "eng:A-2",
    role: "engineer",
    card_id: "A-2",
    project: "p",
    machine: "bad",
    runtime: "fake",
    handle: "h",
    cwd: "/r/bad",
    status: "running",
    started_at: 1,
  });
  t.answers.bad = "no-answer";
  await t.tick();
  t.w.clock.advance(OUTAGE_REPORT_AFTER_MS);
  await t.ticks(2);
  expect(t.state("bad")).toBe("broken");
  expect(t.w.store.getSession("s1")?.status).toBe("running");
});

test("a spawn that syncs an old worker with success places on it", async () => {
  const t = rig();
  t.answers.bad = "old-version";
  await t.ticks(3);
  expect(t.state("bad")).toBe("repairing");
  const deps = { sync: async () => ok(undefined), store: t.w.store };
  const intents = { hold: () => true };
  const probe = await syncStale(
    deps,
    { reachable: new Set(["good"]), stale: new Map([["bad", "0.0.1"]]) },
    intents,
  );
  expect(probe.reachable.has("bad")).toBe(true);
  expect(t.state("bad")).toBe("ok");
  expect(
    placeEngineer({
      machines: { bad: { slots: 1, repos: { p: ["/r/bad"] } } },
      project: "p",
      running: [],
      reachable: probe.reachable,
      unhealthy: unhealthyMachines(t.w.store, ["bad"]),
    }).ok,
  ).toBe(true);
});

test("a disk repair that read fine is broken only by a newer critical reading", async () => {
  const t = rig();
  t.disk("bad", true);
  await t.ticks(2);
  t.endRepair("bad", { ok: true, detail: "exit 0", still_critical: false });
  // Nothing newer than the result: the worker waits, and is broken 15 minutes after the result.
  await t.ticks(3);
  expect(t.state("bad")).toBe("repairing");
  expect(t.needs()).toHaveLength(0);
  t.w.clock.advance(AFTER_REPAIR_LIMIT);
  await t.ticks(2);
  expect(t.state("bad")).toBe("broken");
  expect(t.needs()).toHaveLength(1);
  expect(t.repairs()).toHaveLength(1);
});

test("a critical reading newer than a fine disk repair breaks the worker", async () => {
  const t = rig();
  t.disk("bad", true);
  await t.ticks(2);
  t.disk("bad", false);
  t.endRepair("bad", { ok: true, detail: "exit 0", still_critical: false });
  t.disk("bad", true);
  await t.ticks(3);
  expect(t.state("bad")).toBe("broken");
  expect(t.needs()).toHaveLength(1);
});

test("a deferral of the probe changes no health, a failed probe is no answer", async () => {
  const t = rig();
  Object.assign(t.w.ctx.seams.worker, {
    probe: async () => {
      throw new TickCallError("the pass budget ended", true);
    },
  });
  await expect(t.tick()).rejects.toBeInstanceOf(TickCallError);
  expect(t.events("machine.health")).toHaveLength(0);
  Object.assign(t.w.ctx.seams.worker, {
    probe: async (alias: string) => {
      if (alias === "bad") throw new Error("ssh fell over");
      return "ok";
    },
  });
  await t.tick();
  expect(t.state("bad")).toBe("repairing");
  expect(healthOf(t.w.store, "bad").reason).toBe("no-answer");
  expect(t.state("good")).toBe("ok");
});

test("a repair that ends while the worker is looked at is judged by the next pass", async () => {
  const t = rig();
  t.answers.bad = "old-version";
  await t.ticks(2);
  // The probe sees the old version, and the repair ends and fixes it just after.
  Object.assign(t.w.ctx.seams.worker, {
    probe: async (alias: string) => {
      if (alias !== "bad") return "ok";
      t.endRepair("bad", { ok: true, detail: "installed" });
      return "old-version";
    },
  });
  await t.tick();
  expect(t.state("bad")).toBe("repairing");
  expect(t.needs()).toHaveLength(0);
  Object.assign(t.w.ctx.seams.worker, { probe: async () => "ok" });
  await t.tick();
  expect(t.state("bad")).toBe("ok");
  expect(t.needs()).toHaveLength(0);
});
