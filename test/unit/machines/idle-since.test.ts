import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type MachinePowerRow, MIGRATIONS, Store } from "../../../src/core/store.ts";
import { ensureRunning } from "../../../src/machines/ensure.ts";
import { sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import type { WorkerCallError } from "../../../src/remote/worker.ts";
import { scriptedProvider } from "../../helpers/fake-provider.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const START = 100 * MIN;
const provider: ProviderConfig = {
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "vm1",
  account: "a@b.c",
};
const RESULT_OK: "ok" = "ok";
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };

function rig(opts: { idleMinutes?: number; dbPath?: string } = {}) {
  const clock = new FakeClock(START);
  const dbPath = opts.dbPath ?? join(tempDir(), "devd.db");
  const open = () => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error("store");
    return opened.value;
  };
  const store = open();
  let busy = false;
  let lives = 0;
  let onLive = (_n: number) => {};
  let stops = 0;
  const prov: MachineProvider = {
    async start() {
      return ok(undefined);
    },
    async stop() {
      stops++;
      return ok(undefined);
    },
    async identity() {
      return ok({ id: "unused", probe: ["true"] });
    },
    async status() {
      return ok({ state: "running", raw: "RUNNING" });
    },
  };
  const poll = () =>
    sweepMachines({
      config: {
        machines: { vm: { slots: 1, ssh: SSH, provider } },
        sweep: { idle_minutes: opts.idleMinutes ?? 15 },
      },
      store,
      clock,
      providers: () => prov,
      logger: new MemoryLogger(clock),
      worker: {
        async live() {
          onLive(lives++);
          return ok({
            result: RESULT_OK,
            sessions: busy ? [{ session_id: "s1", name: "eng:MOX-1" }] : [],
            foreign: [],
            load1: 0.1,
            cores: 4,
          });
        },
        async status() {
          return err<WorkerCallError>({ kind: "no-answer", detail: "no answer" });
        },
      },
      lockDir: tempDir(),
      warn: () => {},
    });
  return {
    clock,
    store,
    open,
    poll,
    stops: () => stops,
    onLive: (f: (n: number) => void) => {
      onLive = f;
    },
    setBusy: (b: boolean) => {
      busy = b;
    },
    idleSince: () => store.getMachinePower("vm")?.idle_since,
    /** Like `seed`, for a row with idle_since: a base without the column fails by assertion. */
    seedIdle(row: Partial<MachinePowerRow>) {
      const { idle_since: _, ...plain } = row;
      this.seed(plain);
      expect(store.getMachinePower("vm")).toHaveProperty("idle_since");
      this.seed(row);
    },
    /** A running record from `changedAt`, past the grace. */
    seed: (row: Partial<MachinePowerRow> = {}) =>
      store.setMachinePower({
        machine: "vm",
        state: "running",
        changed_at: START,
        idle_polls: 0,
        ...row,
      }),
  };
}

/** Moves the clock to `minute` after START and polls. */
async function pollAt(r: ReturnType<typeof rig>, minute: number) {
  r.clock.advance(START + minute * MIN - r.clock.now());
  await r.poll();
}

describe("idle_since decides the stop", () => {
  test("polls 6 minutes apart stop at minute 18, not minute 12", async () => {
    const r = rig();
    r.seed({ changed_at: START - 20 * MIN });
    for (const m of [0, 6, 12]) {
      await pollAt(r, m);
      expect(r.stops()).toBe(0);
    }
    expect(r.idleSince()).toBe(START);
    await pollAt(r, 18);
    expect(r.stops()).toBe(1);
  });

  test("a busy poll clears idle_since and the next idle poll sets it again", async () => {
    const r = rig();
    r.seed({ changed_at: START - 20 * MIN });
    await pollAt(r, 0);
    expect(r.idleSince()).toBe(START);
    r.setBusy(true);
    await pollAt(r, 6);
    expect(r.idleSince()).toBeNull();
    r.setBusy(false);
    await pollAt(r, 12);
    expect(r.idleSince()).toBe(START + 12 * MIN);
    expect(r.stops()).toBe(0);
  });

  test("a 40 minute gap with the machine idle at both ends stops at the second poll", async () => {
    const r = rig();
    r.seed({ changed_at: START - 20 * MIN });
    await pollAt(r, 0);
    expect(r.stops()).toBe(0);
    await pollAt(r, 40);
    expect(r.stops()).toBe(1);
  });

  test("an elapsed threshold waits for the grace, then stops at the next poll", async () => {
    const r = rig();
    r.seedIdle({ changed_at: START - 5 * MIN, idle_since: START - 30 * MIN });
    await pollAt(r, 0);
    expect(r.stops()).toBe(0);
    await pollAt(r, 5 - 1);
    expect(r.stops()).toBe(0);
    await pollAt(r, 5);
    expect(r.stops()).toBe(1);
  });

  test("idle_since survives a new store object over the same database", async () => {
    const r = rig();
    r.seed({ changed_at: START - 20 * MIN });
    await pollAt(r, 0);
    const again = r.open();
    expect(again.getMachinePower("vm")?.idle_since).toBe(START);
  });

  test("a machine first seen running gets idle_since at that poll", async () => {
    const r = rig();
    await pollAt(r, 3);
    expect(r.store.getMachinePower("vm")).toMatchObject({
      state: "running",
      changed_at: START + 3 * MIN,
      idle_since: START + 3 * MIN,
    });
  });

  test("a stop clears idle_since", async () => {
    const r = rig();
    r.seedIdle({ changed_at: START - 20 * MIN, idle_since: START - 30 * MIN });
    expect(r.idleSince()).toBe(START - 30 * MIN);
    await pollAt(r, 0);
    expect(r.stops()).toBe(1);
    expect(r.store.getMachinePower("vm")).toMatchObject({ state: "stopped", idle_since: null });
  });

  test("a start clears idle_since and the next idle poll sets it afresh", async () => {
    const r = rig();
    r.seed({ changed_at: START - 20 * MIN });
    await pollAt(r, 0);
    expect(r.idleSince()).toBe(START);
    const provider = scriptedProvider({
      statuses: ["stopped"],
      onStart: (set) => set(["running"]),
    });
    const started = await ensureRunning({
      alias: "vm",
      provider,
      transport: sequencedTransport([ran(0)], r.clock, 0),
      store: r.store,
      clock: r.clock,
    });
    expect(started.ok).toBe(true);
    expect(provider.calls).toContain("start");
    expect(r.idleSince()).toBeNull();
    await pollAt(r, 20);
    expect(r.idleSince()).toBe(r.clock.now());
  });

  test("an idle stretch restarted during the stop claim keeps the machine running", async () => {
    const r = rig();
    r.seedIdle({ changed_at: START - 20 * MIN, idle_since: START - 30 * MIN });
    // The first look in the stop claim is the second live call of the poll.
    r.onLive((n) => {
      const now = r.store.getMachinePower("vm");
      if (n === 1 && now !== null) r.store.setMachinePower({ ...now, idle_since: START });
    });
    await pollAt(r, 0);
    expect(r.stops()).toBe(0);
    expect(r.idleSince()).toBe(START);
  });

  test("a database from before the migration upgrades with null idle_since", async () => {
    const dbPath = join(tempDir(), "old.db");
    const old = new Database(dbPath);
    old.run("PRAGMA foreign_keys = ON");
    for (const m of MIGRATIONS.slice(0, 39)) old.run(m.sql);
    old.run("PRAGMA user_version = 39");
    old
      .query(
        "INSERT INTO machine_power (machine, state, changed_at, idle_polls) VALUES ('vm','running',?,4)",
      )
      .run(START - 20 * MIN);
    old.close();
    const r = rig({ dbPath });
    expect(r.idleSince()).toBeNull();
    await pollAt(r, 0);
    expect(r.idleSince()).toBe(START);
  });
});
