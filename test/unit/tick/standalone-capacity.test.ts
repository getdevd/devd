/** The tick's room count and recorded capacity on a standalone install follow the plan and the machine. */
import { expect, test } from "bun:test";
import type { Config } from "../../../src/core/config.ts";
import type { Store } from "../../../src/core/store.ts";
import { capacityStep } from "../../../src/tick/capacity.ts";
import { workerRoom } from "../../../src/tick/finish.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { world } from "../../helpers/verify-landed-world.ts";

const PLAN_EVENT = "machine.plan";
const slotsMod = await import("../../../src/sessions/standalone-slots.ts").catch(() => null);
const rulesMod = await import("../../../src/tick/rules.ts");

/** The module, after the assertion that it exists: a base without it fails by assertion. */
function loaded<T>(value: T | null | undefined, what: string): T {
  expect(value !== null && value !== undefined).toBe(true);
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
}

const SIZE = { cores: 10, gib: 32 };

const standaloneLimits = (...a: Parameters<NonNullable<typeof slotsMod>["standaloneLimits"]>) =>
  loaded(slotsMod, "standalone-slots").standaloneLimits(...a);
const lacksResumeRoom = (...a: Parameters<typeof rulesMod.lacksResumeRoom>) =>
  loaded(rulesMod.lacksResumeRoom, "lacksResumeRoom")(...a);

/** A world on a standalone config (no `machines`, no `hq`) that starts cards with no lead session. */
function standalone(plan: string, extra: Partial<Config> = {}) {
  const w = world();
  const { machines: _machines, maxEngineers: _max, ...rest } = w.ctx.config;
  const config: Config = { ...rest, tick: { start_without_tl: true }, ...extra };
  w.store.appendEvent(PLAN_EVENT, { plan, read_at: 1 });
  const life = {
    ...w.ctx.life,
    machines: undefined,
    maxEngineers: undefined,
    standalone: standaloneLimits(config, w.store, SIZE),
  };
  const ctx = { ...w.ctx, config, life, machineSize: SIZE };
  return { w, ctx, config };
}

let seq = 0;
/** Inserts a running session on `hq`: an Engineer, or a verifier. */
function addRow(w: { store: Store }, verifier = false): string {
  seq += 1;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  w.store.insertSession({
    session_id: id,
    name: `${verifier ? "ver" : "eng"}:B-${seq}`,
    role: "engineer",
    card_id: `B-${seq}`,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: tempDir(),
    status: "running",
    started_at: 1_000 + seq,
    ...(verifier ? { verifier: true } : {}),
  });
  return id;
}

test("workerRoom counts the free Engineer slots of the plan, and none with machines and no worker", () => {
  const s = standalone("max_5x");
  addRow(s.w);
  expect(workerRoom(s.ctx, "p")).toEqual({ room: 1, free: ["hq"] });
  addRow(s.w);
  expect(workerRoom(s.ctx, "p").room).toBe(0);
  const fleet = { ...s.ctx, config: { ...s.config, machines: { hq: { slots: 4 } } } };
  expect(workerRoom(fleet, "p").room).toBe(0);
});

test("lacksResumeRoom is true for a gone Engineer when the plan's slots are taken, false for a verifier", () => {
  const s = standalone("pro");
  const gone = (verifier: boolean) => {
    const id = verifier ? s.w.verifierAt(5_000) : addRow(s.w);
    const row = s.w.store.getSession(id);
    if (row === null) throw new Error("row");
    return row;
  };
  const none = gone(false);
  s.w.store.recordSessionExit(none.session_id, null);
  // No Engineer runs: the one slot is free.
  expect(lacksResumeRoom(none, s.ctx)).toBe(false);
  addRow(s.w);
  expect(lacksResumeRoom(none, s.ctx)).toBe(true);
  const verifier = gone(true);
  expect(lacksResumeRoom(verifier, s.ctx)).toBe(false);
});

test("capacityStep stores hq's number once, again after a plan change, and not on a pass with no change", () => {
  const s = standalone("max_20x");
  const sets = () =>
    s.w.store
      .eventsOfKind("capacity.set")
      .map((e): [unknown, unknown] => [e.data.machine, e.data.slots]);
  capacityStep(s.w.store, s.config, SIZE);
  capacityStep(s.w.store, s.config, SIZE);
  expect(sets()).toEqual([["hq", 4]]);
  s.w.store.appendEvent(PLAN_EVENT, { plan: "pro", read_at: 2 });
  capacityStep(s.w.store, s.config, SIZE);
  capacityStep(s.w.store, s.config, SIZE);
  expect(sets()).toEqual([
    ["hq", 4],
    ["hq", 1],
  ]);
});
