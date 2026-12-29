import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection, ProviderConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import type { SweepDeps } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const gce = (instance: string): ProviderConfig => ({
  kind: "gce",
  project: "p",
  zone: "z",
  instance,
  account: "a@b.c",
});
const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const CONNECTIONS = {
  personal: {
    kind: "linear",
    workspace: "personal",
    team: "MOX",
    api_key_env: "LINEAR_API_KEY",
    states: STATES,
  },
} satisfies Record<string, Connection>;

/** Loads the sweep inside the test, so a base without the change fails by assertion. */
async function sweepMachines(d: SweepDeps) {
  const mod = await import("../../../src/machines/sweep.ts").catch(() => null);
  expect(mod).not.toBeNull();
  if (mod === null) throw new Error("unreachable");
  return mod.sweepMachines(d);
}

function session(id: number, status: NewSession["status"], card: string | null): NewSession {
  return {
    session_id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
    name: `eng:${card ?? "NONE"}-${id}`,
    role: "engineer",
    card_id: card,
    project: "p1",
    machine: "vm",
    runtime: "remote",
    handle: "h",
    cwd: "/r",
    status,
    started_at: 1,
  };
}

function rig(opts: { alias?: string; keep?: boolean; config?: SweepDeps["config"] }) {
  const alias = opts.alias ?? "vm";
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.setMachinePower({
    machine: alias,
    state: "running",
    changed_at: 0,
    idle_polls: 5,
    idle_since: 0,
  });
  clock.advance(30 * MIN);
  const calls: string[] = [];
  let live: { session_id: string; name: string }[] = [];
  const provider: MachineProvider = {
    async start() {
      return ok(undefined);
    },
    async stop() {
      calls.push("stop");
      return ok(undefined);
    },
    async identity() {
      return ok({ id: "unused", probe: ["true"] });
    },
    async status() {
      return ok({ state: "running", raw: "RUNNING" });
    },
  };
  const logger = new MemoryLogger(clock);
  const deps: SweepDeps = {
    config: opts.config ?? {
      machines: {
        [alias]: {
          slots: 1,
          ssh: SSH,
          provider: gce("vm1"),
          ...(opts.keep === true
            ? { keep_until: new Date(1_000_000 + 200 * MIN).toISOString() }
            : {}),
        },
      },
      connections: CONNECTIONS,
      sweep: { idle_minutes: 1 },
    },
    store,
    clock,
    providers: () => provider,
    logger,
    worker: {
      async live() {
        return ok({ result: "ok", sessions: live, foreign: [], load1: 0.1, cores: 4 });
      },
      async status() {
        return err({ kind: "no-answer", detail: "no answer" });
      },
    },
    lockDir: tempDir(),
    warn: () => {},
  };
  const poll = () => sweepMachines(deps);
  const infos = () =>
    logger.lines.flatMap((l) => (l.kind === "message" && l.level === "info" ? [l.text] : []));
  const logged = () => JSON.stringify(logger.lines);
  const setLive = (l: { session_id: string; name: string }[]) => {
    live = l;
  };
  return { store, clock, calls, poll, setLive, infos, logged };
}

function tracked(r: ReturnType<typeof rig>, card: string, state_name: string) {
  r.store.upsertTrackerCard({
    connection: "personal",
    linear_id: LinearId.parse(card),
    title: "t",
    state_id: "s1",
    state_name,
    url: "",
    refreshed_at: 1,
  });
  if (state_name === "Todo") r.store.observeCardStage(card, "todo");
}

describe("sweepMachines: an idle machine with no ready work", () => {
  test("is stopped once after 30 idle minutes, and the stop is recorded", async () => {
    const r = rig({ config: cfg({ idle_minutes: 30 }) });
    await r.poll();
    expect(r.calls).toEqual(["stop"]);
    expect(r.store.getMachinePower("vm")?.state).not.toBe("running");
  });

  test("a live session keeps it", async () => {
    const r = rig({ config: cfg({ idle_minutes: 30 }) });
    r.store.insertSession(session(1, "running", "MOX-1"));
    await r.poll();
    expect(r.calls).toEqual([]);
  });

  test("three untaken ready cards set idle_since, and the stop comes once", async () => {
    const r = rig({ config: cfg({ idle_minutes: 10 }) });
    r.store.setMachinePower({
      machine: "vm",
      state: "running",
      changed_at: 0,
      idle_polls: 0,
      idle_since: null,
    });
    for (const c of ["MOX-2", "MOX-3", "MOX-4"]) tracked(r, c, "Todo");
    await r.poll();
    expect(r.store.getMachinePower("vm")?.idle_since).toBe(r.clock.now());
    expect(r.calls).toEqual([]);
    r.clock.advance(10 * MIN + 1);
    await r.poll();
    expect(r.calls).toEqual(["stop"]);
  });

  test("with ready cards, an ordinary session row keeps it", async () => {
    const r = rig({ config: cfg({ idle_minutes: 30 }) });
    for (const c of ["MOX-2", "MOX-3", "MOX-4"]) tracked(r, c, "Todo");
    r.store.insertSession(session(1, "running", "MOX-9"));
    await r.poll();
    expect(r.calls).toEqual([]);
    expect(r.store.getMachinePower("vm")?.idle_since).toBeNull();
  });

  test("with ready cards, keep_until keeps it", async () => {
    const r = rig({ keep: true, config: cfg({ idle_minutes: 30 }, true) });
    tracked(r, "MOX-2", "Todo");
    await r.poll();
    expect(r.calls).toEqual([]);
  });

  test("with ready cards, a listed session keeps it", async () => {
    const r = rig({ config: cfg({ idle_minutes: 30 }) });
    tracked(r, "MOX-2", "Todo");
    r.setLive([{ session_id: "00000000-0000-4000-8000-000000000042", name: "eng:x" }]);
    await r.poll();
    expect(r.calls).toEqual([]);
    expect(r.store.getMachinePower("vm")?.idle_since).toBeNull();
  });

  test("with ready cards, the 10-minute grace after a start holds", async () => {
    const r = rig({ config: cfg({ idle_minutes: 1 }) });
    tracked(r, "MOX-2", "Todo");
    r.store.setMachinePower({
      machine: "vm",
      state: "running",
      changed_at: r.clock.now() - 5 * MIN,
      idle_polls: 5,
      idle_since: r.clock.now() - 20 * MIN,
    });
    await r.poll();
    expect(r.calls).toEqual([]);
    r.clock.advance(5 * MIN + 1);
    await r.poll();
    expect(r.calls).toEqual(["stop"]);
  });

  test("a poll with ready cards logs no ready-card wait, and the source has none", async () => {
    const r = rig({ config: cfg({ idle_minutes: 30 }) });
    for (const c of ["MOX-2", "MOX-3", "MOX-4"]) tracked(r, c, "Todo");
    await r.poll();
    expect(r.logged()).not.toContain("a ready card waits");
    const src = await Bun.file("src/machines/sweep.ts").text();
    expect(src).not.toContain("readyCardWaits");
    expect(src).not.toContain("readyTrackerCards");
  });

  test("a reserved machine stays after 60 idle minutes", async () => {
    const r = rig({ keep: true, config: cfg({ idle_minutes: 30 }, true) });
    idleFor(r, 60);
    await r.poll();
    expect(r.calls).toEqual([]);
  });

  test("N is a setting: with 10 the stop comes at 10 minutes, not before", async () => {
    const r = rig({ config: cfg({ idle_minutes: 10 }) });
    idleFor(r, 9);
    await r.poll();
    expect(r.calls).toEqual([]);
    r.clock.advance(MIN);
    await r.poll();
    expect(r.calls).toEqual(["stop"]);
  });
});

/** Marks the machine idle for `minutes` as of now. */
function idleFor(r: ReturnType<typeof rig>, minutes: number) {
  r.clock.advance(120 * MIN);
  r.store.setMachinePower({
    machine: "vm",
    state: "running",
    changed_at: 0,
    idle_polls: 5,
    idle_since: r.clock.now() - minutes * MIN,
  });
}

function cfg(sweep: { idle_minutes: number }, keep = false): SweepDeps["config"] {
  return {
    machines: {
      vm: {
        slots: 1,
        ssh: SSH,
        provider: gce("vm1"),
        ...(keep ? { keep_until: new Date(1_000_000 + 200 * MIN).toISOString() } : {}),
      },
    },
    connections: CONNECTIONS,
    sweep,
  };
}
