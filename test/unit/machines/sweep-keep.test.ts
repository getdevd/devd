import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Connection, loadConfig, type ProviderConfig } from "../../../src/core/config.ts";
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

function rig(opts: {
  alias?: string;
  /** The hold, as milliseconds after the clock at the first poll. */
  keepIn?: number;
  /** Leave `sweep` out of the config, so the default idle delay applies. */
  defaultDelay?: boolean;
  /** Minutes the machine has been idle at the first poll; default 31. */
  idleFor?: number;
  config?: SweepDeps["config"];
}) {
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
    idle_since: 1_000_000 + 30 * MIN - (opts.idleFor ?? 31) * MIN,
  });
  clock.advance(30 * MIN);
  const warns: string[] = [];
  const calls: string[] = [];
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
          ...(opts.keepIn === undefined
            ? {}
            : { keep_until: new Date(clock.now() + opts.keepIn).toISOString() }),
        },
      },
      connections: CONNECTIONS,
      ...(opts.defaultDelay === true ? {} : { sweep: { idle_minutes: 1 } }),
    },
    store,
    clock,
    providers: () => provider,
    logger,
    worker: {
      async live() {
        return ok({ result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 });
      },
      async status() {
        return err({ kind: "no-answer", detail: "no answer" });
      },
    },
    lockDir: tempDir(),
    warn: (line) => warns.push(line),
  };
  const poll = () => sweepMachines(deps);
  const infos = () =>
    logger.lines.flatMap((l) => (l.kind === "message" && l.level === "info" ? [l.text] : []));
  const logged = () => JSON.stringify(logger.lines);
  return { store, calls, poll, infos, logged, clock, warns };
}

const IN_PROGRESS_TEXT = "a gone session on it has a card In Progress";

/** A rig with a second running machine; `full` fills its only slot with a running Engineer. */
function spare(opts: { full?: boolean }) {
  const config: SweepDeps["config"] = {
    machines: {
      // Full: vm takes no Engineers, so a gone session on it could only resume on vm2.
      vm: {
        slots: 1,
        ssh: SSH,
        provider: gce("vm1"),
        ...(opts.full === true ? { engineers: false } : {}),
      },
      vm2: { slots: 1, ssh: SSH, repos: { p1: ["/r2"] } },
    },
    connections: CONNECTIONS,
    sweep: { idle_minutes: 1 },
  };
  const r = rig({ config });
  r.store.setMachinePower({
    machine: "vm2",
    state: "running",
    changed_at: 0,
    idle_polls: 0,
    idle_since: null,
  });
  if (opts.full === true)
    r.store.insertSession({ ...session(9, "running", "MOX-9"), machine: "vm2" });
  return r;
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
}

describe("sweepMachines: machines it leaves running", () => {
  test("a hold 2 hours ahead keeps the machine; after it ends the next poll stops it", async () => {
    const r = rig({ keepIn: 2 * 60 * MIN, defaultDelay: true });
    await r.poll();
    expect(r.calls).toEqual([]);
    expect(r.infos()).toEqual(["machine vm: not stopped: keep_until is set"]);
    r.clock.advance(2 * 60 * MIN + MIN);
    await r.poll();
    expect(r.calls).toEqual(["stop"]);
  });

  test("with no hold the default delay is 30 minutes: kept at 29, stopped at 31", async () => {
    const early = rig({ defaultDelay: true, idleFor: 29 });
    await early.poll();
    expect(early.calls).toEqual([]);
    const late = rig({ defaultDelay: true, idleFor: 31 });
    await late.poll();
    expect(late.calls).toEqual(["stop"]);
  });

  test("a hold more than 4 hours ahead holds nothing and warns once per poll", async () => {
    const r = rig({ keepIn: 5 * 60 * MIN, defaultDelay: true });
    await r.poll();
    expect(r.calls).toEqual(["stop"]);
    expect(r.warns).toEqual([
      "machine vm: keep_until is more than 4 hours ahead, so it holds nothing",
    ]);
  });

  test("a hold of exactly 4 hours still keeps the machine", async () => {
    const r = rig({ keepIn: 4 * 60 * MIN, defaultDelay: true });
    await r.poll();
    expect(r.calls).toEqual([]);
  });

  test("a running session is not stopped after 3 hours, with a hold or after it ended", async () => {
    for (const keepIn of [undefined, -MIN]) {
      const r = rig({ defaultDelay: true, ...(keepIn === undefined ? {} : { keepIn }) });
      r.store.insertSession(session(1, "running", "MOX-1"));
      r.clock.advance(3 * 60 * MIN);
      await r.poll();
      expect(r.calls).toEqual([]);
    }
  });

  test("a session in each non-gone state keeps the machine", async () => {
    const states: NewSession["status"][] = ["running", "waiting-in-hook"];
    for (const status of states) {
      const r = rig({});
      r.store.insertSession(session(1, status, "MOX-1"));
      await r.poll();
      expect(r.calls).toEqual([]);
      expect(r.infos()).toEqual(["machine vm: not stopped: it has a running session"]);
    }
  });

  test("a gone session whose card is In Progress no longer keeps the machine", async () => {
    const r = spare({});
    r.store.insertSession(session(1, "gone", "MOX-1"));
    tracked(r, "MOX-1", "In Progress");
    await r.poll();
    expect(r.calls).toEqual(["stop"]);
    expect(r.infos()).toEqual([]);
    expect(r.logged()).not.toContain(IN_PROGRESS_TEXT);
  });

  test("strandsResume still holds a gone In Progress session when no slot is free", async () => {
    const r = spare({ full: true });
    r.store.insertSession(session(1, "gone", "MOX-1"));
    tracked(r, "MOX-1", "In Progress");
    await r.poll();
    expect(r.calls).toEqual([]);
    expect(r.logged()).not.toContain(IN_PROGRESS_TEXT);
  });

  test("gone sessions with another card state, or no card, or no session, still stop", async () => {
    const other = rig({});
    other.store.insertSession(session(1, "gone", "MOX-1"));
    tracked(other, "MOX-1", "In Review");
    await other.poll();
    expect(other.calls).toEqual(["stop"]);

    const nocard = rig({});
    nocard.store.insertSession(session(1, "gone", null));
    await nocard.poll();
    expect(nocard.calls).toEqual(["stop"]);

    const none = rig({});
    await none.poll();
    expect(none.calls).toEqual(["stop"]);
  });

  test("an old keep_running: true loads, holds nothing, and the idle worker stops at 30 minutes", async () => {
    const path = join(tempDir(), "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        machines: { "acmeco-2": { slots: 1, ssh: SSH, provider: gce("f2"), keep_running: true } },
      }),
    );
    const loaded = loadConfig(path);
    expect(loaded.ok && loaded.value.machines?.["acmeco-2"]?.keep_running).toBe(true);
    if (!loaded.ok) throw new Error("config");
    const r = rig({ alias: "acmeco-2", defaultDelay: true, config: loaded.value });
    await r.poll();
    expect(r.calls).toEqual(["stop"]);
  });
});

describe("machines.<alias>.keep_running", () => {
  test("a boolean loads and a string is refused naming the key", () => {
    const at = (keep_running: unknown) => {
      const path = join(tempDir(), "config.json");
      writeFileSync(path, JSON.stringify({ machines: { hq: { slots: 1, keep_running } } }));
      return loadConfig(path);
    };
    expect(at(true).ok).toBe(true);
    const res = at("yes");
    expect(!res.ok && res.error.kind === "invalid" && res.error.problems.map((p) => p.key)).toEqual(
      ["machines.hq.keep_running"],
    );
  });
});
