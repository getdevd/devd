/** A standalone install admits Engineers, verifiers and resumes by the one slot number. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, resumeSessionLocked } from "../../../src/sessions/lifecycle.ts";
import { placeEngineer } from "../../../src/sessions/place.ts";
import { createSlotLedger } from "../../../src/sessions/slots.ts";
import { placementOf } from "../../../src/sessions/spawn.ts";
import { workerRoom } from "../../../src/tick/finish.ts";
import { FakeSlotPorts } from "../../helpers/fake-slot-ports.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { world } from "../../helpers/verify-landed-world.ts";

const PLAN_EVENT = "machine.plan";
const slotsMod = await import("../../../src/sessions/standalone-slots.ts").catch(() => null);
const spawnMod = await import("../../../src/sessions/spawn.ts");

/** The module, after the assertion that it exists: a base without it fails by assertion. */
function loaded<T>(value: T | null | undefined, what: string): T {
  expect(value !== null && value !== undefined).toBe(true);
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
}

const SIZE = { cores: 10, gib: 32 };

const standaloneLimits = (...a: Parameters<NonNullable<typeof slotsMod>["standaloneLimits"]>) =>
  loaded(slotsMod, "standalone-slots").standaloneLimits(...a);
const ledgerCapOf = (...a: Parameters<NonNullable<typeof slotsMod>["ledgerCapOf"]>) =>
  loaded(slotsMod, "standalone-slots").ledgerCapOf(...a);
const standaloneVerifierRefusal = (...a: Parameters<typeof spawnMod.standaloneVerifierRefusal>) =>
  loaded(spawnMod.standaloneVerifierRefusal, "standaloneVerifierRefusal")(...a);

type Plan = "max_20x" | "max_5x";

function rig(plan: Plan, extra: Partial<Config> = {}, env: Record<string, string> = {}) {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.appendEvent(PLAN_EVENT, { plan, read_at: clock.now() });
  const config: Config = { connections: {}, projects: {}, ...extra };
  const standalone = standaloneLimits(config, store, SIZE);
  const ports = new FakeSlotPorts();
  const ledger = createSlotLedger({
    env: { DEVD_BOX_DIR: join(dir, "box"), HOME: dir, ...env },
    ports,
    defaultCap: ledgerCapOf(standalone),
  });
  const runner = new StubRunner();
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: config.machines,
    maxEngineers: config.maxEngineers,
    standalone,
    slots: ledger,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
  };
  let n = 0;
  /** A session on `hq`: running, or gone (a crash) with its card known open. */
  const add = (opts: { verifier?: boolean; gone?: boolean } = {}): string => {
    n += 1;
    const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    insertOpen(store, {
      session_id: id,
      name: `${opts.verifier === true ? "ver" : "eng"}:A-${n}`,
      role: "engineer",
      card_id: `A-${n}`,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: clock.now() + n,
      ...(opts.verifier === true ? { verifier: true } : {}),
    });
    if (opts.gone === true) store.recordSessionExit(id, null);
    else runner.status_.set(id, "running");
    return id;
  };
  const place = (verifier = false) =>
    placementOf(
      {
        project: "p",
        noHq: false,
        repoKey: undefined,
        machine: undefined,
        cloneRoot: undefined,
        repos: undefined,
        ...(verifier ? { verifier: true } : {}),
      },
      {
        store,
        machines: config.machines,
        worker: undefined,
        maxEngineers: config.maxEngineers,
        loads: undefined,
        standalone,
      },
      new Set(),
    );
  const resume = (id: string) =>
    resumeSessionLocked({ session: id, message: undefined, env: {}, exact: true }, deps);
  const take = (name: string) => ledger.take(name, process.pid);
  return { store, config, standalone, deps, ports, add, place, resume, take, ledger, clock };
}

test("on max_20x the third Engineer passes the placement and the ledger, and the fifth is refused", async () => {
  const r = rig("max_20x");
  for (let i = 0; i < 2; i += 1) r.add();
  expect(r.place().ok).toBe(true);
  r.ports.alive.add(process.pid);
  for (let i = 0; i < 3; i += 1) expect((await r.take(`eng:L-${i}`)).ok).toBe(true);
  for (let i = 0; i < 2; i += 1) r.add();
  expect(r.place().ok).toBe(false);
});

test("on max_5x the third Engineer is refused, and with maxEngineers 1 the second", () => {
  const five = rig("max_5x");
  for (let i = 0; i < 2; i += 1) five.add();
  expect(five.place().ok).toBe(false);
  const one = rig("max_5x", { maxEngineers: 1 });
  one.add();
  expect(one.place().ok).toBe(false);
});

test("four stopped Engineers resume in turn on max_20x; the third resume is full on max_5x", async () => {
  const big = rig("max_20x");
  const ids = [1, 2, 3, 4].map(() => big.add({ gone: true }));
  for (const id of ids) {
    const res = await big.resume(id);
    expect(res.ok).toBe(true);
  }
  const small = rig("max_5x");
  const gone = [1, 2, 3].map(() => small.add({ gone: true }));
  const results = [];
  for (const id of gone) results.push(await small.resume(id));
  expect(results.map((x) => x.ok)).toEqual([true, true, false]);
  const third = results[2];
  expect(third?.ok === false && third.error.kind === "refused" && third.error.full).toBe(true);
});

test("with every Engineer slot running a verifier start and a verifier resume pass", async () => {
  const r = rig("max_20x");
  for (let i = 0; i < 4; i += 1) r.add();
  expect(r.place().ok).toBe(false);
  expect(r.place(true).ok).toBe(true);
  expect(standaloneVerifierRefusal({ machine: undefined, verifier: true }, r)).toBeNull();
  const id = r.add({ verifier: true, gone: true });
  const res = await r.resume(id);
  expect(res.ok).toBe(true);
});

test("with one verifier running a second direct start and a verifier resume are refused", async () => {
  const r = rig("max_20x");
  r.add({ verifier: true });
  expect(standaloneVerifierRefusal({ machine: undefined, verifier: true }, r)).toContain(
    "1 of 1 verifier slots",
  );
  expect(standaloneVerifierRefusal({ machine: undefined }, r)).toBeNull();
  const id = r.add({ verifier: true, gone: true });
  const res = await r.resume(id);
  expect(res.ok).toBe(false);
  const two = rig("max_20x", { hq_verifier_slots: 2 });
  two.add({ verifier: true });
  expect(standaloneVerifierRefusal({ machine: undefined, verifier: true }, two)).toBeNull();
});

test("DEVD_BOX_MAX_CHILDREN beats the default cap of the ledger", async () => {
  const cases: [string, number][] = [
    ["5", 5],
    ["1", 1],
  ];
  for (const [cap, takes] of cases) {
    const r = rig("max_20x", {}, { DEVD_BOX_MAX_CHILDREN: cap });
    r.ports.alive.add(process.pid);
    let ok = 0;
    for (let i = 0; i < 7; i += 1) if ((await r.take(`eng:L-${i}`)).ok) ok += 1;
    expect(ok).toBe(takes);
  }
});

test("a config with machines keeps a ledger default of 2 and the slots of machines.hq", async () => {
  const r = rig("max_20x", { machines: { hq: { slots: 3 } } });
  expect(r.standalone).toBeUndefined();
  r.ports.alive.add(process.pid);
  expect([(await r.take("a")).ok, (await r.take("b")).ok, (await r.take("c")).ok]).toEqual([
    true,
    true,
    false,
  ]);
  for (let i = 0; i < 3; i += 1) r.add();
  const placed = placeEngineer({
    machines: r.config.machines,
    project: "p",
    running: r.store.runningSessions(),
    reachable: new Set(["hq"]),
  });
  expect(placed.ok).toBe(false);
});

/** The room `mainRoom` reports, through `workerRoom`, with `running` Engineers on a standalone install. */
function roomOf(config: Config, running: number): number {
  const w = world();
  w.store.appendEvent(PLAN_EVENT, { plan: "max_5x", read_at: 1 });
  for (let i = 0; i < running; i += 1) {
    const id = `00000000-0000-4000-8000-${String(900 + i).padStart(12, "0")}`;
    w.store.insertSession({
      session_id: id,
      name: `eng:R-${i}`,
      role: "engineer",
      card_id: `R-${i}`,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: 1_000 + i,
    });
  }
  const { machines: _machines, maxEngineers: _max, ...rest } = w.ctx.config;
  const ctx = {
    ...w.ctx,
    config: { ...rest, ...config, tick: { start_without_tl: true } },
    machineSize: SIZE,
  };
  return workerRoom(ctx, "p").room;
}

test("maxEngineers 5 on max_5x holds five Engineers, refuses the sixth, and leaves the verifier a ledger slot", async () => {
  const r = rig("max_5x", { maxEngineers: 5 });
  expect(ledgerCapOf(r.standalone)).toBe(6);
  for (let i = 0; i < 5; i += 1) {
    expect(r.place().ok).toBe(true);
    r.add();
  }
  expect(r.place().ok).toBe(false);
  expect(roomOf(r.config, 5)).toBe(0);
  expect(roomOf(r.config, 4)).toBe(1);
  r.ports.alive.add(process.pid);
  for (let i = 0; i < 5; i += 1) expect((await r.take(`eng:L-${i}`)).ok).toBe(true);
  expect((await r.take("ver:L")).ok).toBe(true);
  expect((await r.take("one-more")).ok).toBe(false);
});
