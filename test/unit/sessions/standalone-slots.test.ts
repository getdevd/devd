/** A standalone install's Engineer slots come from the Claude plan and the machine. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PLAN_EVENT = "machine.plan";
const PLAN_READ_INTERVAL_MS = 24 * 60 * 60 * 1000;
const slotsMod = await import("../../../src/sessions/standalone-slots.ts").catch(() => null);
const planMod = await import("../../../src/sessions/claude/plan.ts").catch(() => null);

/** The module, after the assertion that it exists: a base without it fails by assertion. */
function loaded<T>(value: T | null | undefined, what: string): T {
  expect(value !== null && value !== undefined).toBe(true);
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
}

const parsePlan = (...a: Parameters<NonNullable<typeof planMod>["parsePlan"]>) =>
  loaded(planMod, "claude/plan").parsePlan(...a);
const readPlan = (...a: Parameters<NonNullable<typeof planMod>["readPlan"]>) =>
  loaded(planMod, "claude/plan").readPlan(...a);
const planStep = (...a: Parameters<NonNullable<typeof slotsMod>["planStep"]>) =>
  loaded(slotsMod, "standalone-slots").planStep(...a);
const standaloneLimits = (...a: Parameters<NonNullable<typeof slotsMod>["standaloneLimits"]>) =>
  loaded(slotsMod, "standalone-slots").standaloneLimits(...a);
const standaloneSlots = (...a: Parameters<NonNullable<typeof slotsMod>["standaloneSlots"]>) =>
  loaded(slotsMod, "standalone-slots").standaloneSlots(...a);

const config = (extra: Partial<Config> = {}): Config => ({
  connections: {},
  projects: {},
  ...extra,
});

function world(start = 1_000) {
  const clock = new FakeClock(start);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const plan = (p: string) => store.appendEvent(PLAN_EVENT, { plan: p, read_at: clock.now() });
  return { clock, store, plan };
}

const slotsFor = (plan: string, cores: number, gib: number, extra: Partial<Config> = {}) => {
  const w = world();
  w.plan(plan);
  return standaloneSlots(config(extra), w.store, { cores, gib });
};

test("the default is the smaller of the plan slots and the machine slots", () => {
  expect(slotsFor("max_20x", 10, 32)).toBe(4);
  expect(slotsFor("max_5x", 10, 32)).toBe(2);
  expect(slotsFor("pro", 10, 32)).toBe(1);
  expect(slotsFor("unknown", 10, 32)).toBe(2);
  expect(slotsFor("max_20x", 4, 16)).toBe(2);
  expect(slotsFor("max_20x", 2, 4)).toBe(1);
  expect(slotsFor("max_20x", 16, 128)).toBe(4);
});

test("a machine with no stored plan counts as unknown, and maxEngineers wins", () => {
  const w = world();
  expect(standaloneSlots(config(), w.store, { cores: 10, gib: 32 })).toBe(2);
  expect(slotsFor("pro", 10, 32, { maxEngineers: 3 })).toBe(3);
  expect(slotsFor("max_20x", 2, 4, { maxEngineers: 6 })).toBe(6);
});

test("the limits exist on a standalone install only, and the verifier slots default to 1", () => {
  const w = world();
  w.plan("max_5x");
  const size = { cores: 10, gib: 32 };
  expect(standaloneLimits(config(), w.store, size)).toEqual({ slots: 2, verifiers: 1 });
  expect(standaloneLimits(config({ hq_verifier_slots: 2 }), w.store, size)?.verifiers).toBe(2);
  expect(
    standaloneLimits(config({ machines: { hq: { slots: 4 } } }), w.store, size),
  ).toBeUndefined();
  const ssh = { host: "h", user: "u", key: "/k" };
  expect(standaloneLimits(config({ hq: ssh }), w.store, size)).toBeUndefined();
});

test("the parser reads the plan from the two fields of the auth status", () => {
  expect(parsePlan('{"loggedIn":true,"subscriptionType":"max","planTier":"max_20x"}')).toBe(
    "max_20x",
  );
  expect(
    parsePlan('{"loggedIn":true,"subscriptionType":"max","planTier":"default_claude_max_5x"}'),
  ).toBe("max_5x");
  expect(parsePlan('{"loggedIn":true,"subscriptionType":"pro"}')).toBe("pro");
  expect(parsePlan('{"loggedIn":true}')).toBe("unknown");
  expect(parsePlan("not json")).toBe("unknown");
  expect(parsePlan("[1]")).toBe("unknown");
});

/** A process runner that counts its calls and answers each with the next reply. */
function counting(replies: (string | null)[]) {
  const calls: RunRequest[] = [];
  const runOverride = async (req: RunRequest) => {
    calls.push(req);
    const text = replies[Math.min(calls.length - 1, replies.length - 1)] ?? null;
    return text === null
      ? ok({
          pid: 1,
          exitCode: 1,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "boom",
          truncated: false,
          durationMs: 1,
        })
      : ok({
          pid: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: text,
          stderr: "",
          truncated: false,
          durationMs: 1,
        });
  };
  return { calls, runOverride };
}

const MAX20 = '{"loggedIn":true,"subscriptionType":"max","planTier":"max_20x"}';
const PRO = '{"loggedIn":true,"subscriptionType":"pro"}';

test("the plan is read once on the first pass, not again within 24 hours, and once a day later", async () => {
  const w = world();
  const run = counting([MAX20, PRO]);
  const read = () =>
    readPlan(
      { HOME: "/h" },
      { clock: w.clock, logger: { log: () => {} }, runOverride: run.runOverride },
    );
  expect(await planStep(w.store, w.clock, read)).toBe(true);
  expect(run.calls).toHaveLength(1);
  expect(run.calls[0]?.args).toEqual(["auth", "status", "--json"]);
  w.clock.advance(PLAN_READ_INTERVAL_MS - 1);
  expect(await planStep(w.store, w.clock, read)).toBe(false);
  expect(run.calls).toHaveLength(1);
  w.clock.advance(1);
  expect(await planStep(w.store, w.clock, read)).toBe(true);
  expect(run.calls).toHaveLength(2);
  expect(w.store.eventsOfKind(PLAN_EVENT).map((e) => e.data.plan)).toEqual(["max_20x", "pro"]);
});

test("a failed read keeps the stored plan, and gives unknown when none is stored", async () => {
  const w = world();
  const run = counting([null]);
  const read = () =>
    readPlan({}, { clock: w.clock, logger: { log: () => {} }, runOverride: run.runOverride });
  await planStep(w.store, w.clock, read);
  expect(w.store.newestEventOfKind(PLAN_EVENT)?.data.plan).toBe("unknown");
  w.plan("max_20x");
  w.clock.advance(PLAN_READ_INTERVAL_MS);
  await planStep(w.store, w.clock, read);
  expect(w.store.newestEventOfKind(PLAN_EVENT)?.data.plan).toBe("max_20x");
  expect(standaloneSlots(config(), w.store, { cores: 10, gib: 32 })).toBe(4);
});

test("the slot count reads the stored plan and runs no process", () => {
  const w = world();
  w.plan("pro");
  const run = counting([MAX20]);
  expect(standaloneLimits(config(), w.store, { cores: 10, gib: 32 })?.slots).toBe(1);
  expect(run.calls).toHaveLength(0);
});
