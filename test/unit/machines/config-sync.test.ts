import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { machineDeps } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { depsFor, HQ_SSH, homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** One fake worker: its config file text, and how its calls behave. */
export type FakeWorker = {
  text: string;
  down?: boolean;
  writeFails?: boolean;
  version?: string;
  writes: number;
};

/** The write command: a compare-and-rename of the stdin bytes, as the real script does. */
export function write(w: FakeWorker, stdin: string) {
  if (w.writeFails) return ran(4);
  const [oldB64 = "", newB64 = ""] = stdin.split("\n");
  if (Buffer.from(w.text, "utf8").toString("base64") !== oldB64) return ran(3);
  w.text = Buffer.from(newB64, "base64").toString("utf8");
  w.writes++;
  return ran(0);
}

/**
 * A transport over fake workers. A read prints the file, a write command is a
 * compare-and-rename of the stdin bytes, and `devd --version` prints the worker's version.
 */
export function workerConfigs(workers: Record<string, FakeWorker>): Transport {
  return {
    async exec(machine, argv, opts) {
      const w = workers[machine];
      if (w === undefined) return err({ kind: "unknown-machine", machine });
      if (w.down) return err({ kind: "unreachable", detail: "no route" });
      if (argv[0] === "devd") return ran(0, `${w.version ?? "9.9.9"}\n`);
      if (argv[0] !== "sh") return ran(0);
      return (argv[2] ?? "").includes("flock") ? write(w, opts.stdin ?? "") : ran(0, w.text);
    },
  };
}

/** The new module is loaded here, so a base without it fails by assertion and not on load. */
async function syncProjectKeys(...args: Parameters<SyncFn>): ReturnType<SyncFn> {
  const mod = await import("../../../src/machines/config-sync.ts").catch(() => null);
  expect(mod?.syncProjectKeys).toBeDefined();
  if (mod === null) throw new Error("the module is missing");
  return mod.syncProjectKeys(...args);
}
type SyncFn = typeof import("../../../src/machines/config-sync.ts").syncProjectKeys;

const HQ = {
  projects: {
    devd: { repo: "/hq/devd", teams: ["FRX", "AGX"], card_team: "AGX" },
    other: { repo: "/hq/other", teams: ["X"] },
  },
};
const worker = (projects: object, extra: object = {}): FakeWorker => ({
  text: `${JSON.stringify({ keep: 1, projects, ...extra })}\n`,
  writes: 0,
});
const read = (w: FakeWorker) => JSON.parse(w.text);

test("one sync copies teams and card_team, a second changes nothing", async () => {
  const w = worker({
    devd: { repo: "/w/devd", teams: ["FRX"], extra: true },
    other: { repo: "/w/o", teams: ["X"] },
  });
  const t = workerConfigs({ w1: w });
  const first = await syncProjectKeys(t, "w1", HQ);
  expect(first.mismatches).toEqual([]);
  const cfg = read(w);
  expect(cfg.projects.devd).toEqual({
    repo: "/w/devd",
    teams: ["FRX", "AGX"],
    card_team: "AGX",
    extra: true,
  });
  expect(cfg.keep).toBe(1);
  expect(w.writes).toBe(1);
  await syncProjectKeys(t, "w1", HQ);
  expect(w.writes).toBe(1);
});

test("a key HQ omits is removed from the worker, other keys stay", async () => {
  const w = worker({ other: { repo: "/w/o", teams: ["X"], card_team: "OLD" } });
  const res = await syncProjectKeys(workerConfigs({ w1: w }), "w1", HQ);
  expect(res.mismatches).toEqual([]);
  expect(read(w).projects.other).toEqual({ repo: "/w/o", teams: ["X"] });
});

test("a failed write names the worker, the project and the key", async () => {
  const w = worker({ devd: { repo: "/w/devd", teams: ["FRX"] } });
  w.writeFails = true;
  const res = await syncProjectKeys(workerConfigs({ w1: w }), "w1", HQ);
  expect(res.mismatches).toEqual([
    "machine w1: project devd key teams differs from HQ: cannot write: exit 4",
    "machine w1: project devd key card_team differs from HQ: cannot write: exit 4",
  ]);
});

test("a worker that is down is named and the others still sync", async () => {
  const down: FakeWorker = { ...worker({}), down: true };
  const ok = worker({ devd: { repo: "/w/devd" } });
  const t = workerConfigs({ w1: down, w2: ok });
  const a = await syncProjectKeys(t, "w1", HQ);
  const b = await syncProjectKeys(t, "w2", HQ);
  expect(a.down).toBe(true);
  expect(a.mismatches[0]).toContain("machine w1");
  expect(b.mismatches).toEqual([]);
  expect(read(ok).projects.devd.card_team).toBe("AGX");
});

const clock = new FakeClock(1_700_000_000_000);
const hqConfig = (teams: string[]) => ({
  connections: {
    one: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K1",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  machines: { w1: { slots: 1, ssh: HQ_SSH }, w2: { slots: 1, ssh: HQ_SSH } },
  projects: { devd: { repo: tempDir(), connection: "one", teams, card_team: teams[0] } },
});
const stale = (): FakeWorker => ({
  text: `${JSON.stringify({ projects: { devd: { repo: "/w/devd", connection: "one" } } })}\n`,
  writes: 0,
});
const teamsOf = (w: FakeWorker) => JSON.parse(w.text).projects.devd;

test("devd config set teams leaves each worker holding the new value", async () => {
  const home = homeWith(hqConfig(["FRX"]));
  mkdirSync(join(home, ".devd", "locks"));
  const w1 = stale();
  const w2: FakeWorker = { ...stale(), down: true };
  const res = await run(["config", "set", "teams", '["AGX","FRX"]', "--project", "devd"], {
    home,
    clock,
    env: { DEVD_ROLE: "tl" },
    transport: workerConfigs({ w1, w2 }),
  });
  expect(teamsOf(w1)).toEqual({
    repo: "/w/devd",
    connection: "one",
    teams: ["AGX", "FRX"],
    card_team: "FRX",
  });
  expect(res.err).toContain("machine w2: down");
  expect(
    JSON.parse(readFileSync(join(home, ".devd", "config.json"), "utf8")).projects.devd.teams,
  ).toEqual(["AGX", "FRX"]);
});

async function spawnSync(w: FakeWorker, version = "9.9.9") {
  const home = homeWith(hqConfig(["AGX", "FRX"]));
  const file = join(home, ".devd", "config.json");
  const loaded = loadConfig(file);
  if (!loaded.ok) throw new Error("config");
  const opened = Store.openIn(join(home, ".devd"), loaded.value, clock);
  if (!opened.ok) throw new Error("store");
  const deps = {
    ...depsFor(
      { home, clock, transport: workerConfigs({ w1: w }) },
      () => {},
      () => {},
    ),
    version,
  };
  const md = machineDeps(loaded.value, {
    store: opened.value,
    logger: new MemoryLogger(clock),
    home: join(home, ".devd"),
    deps,
  });
  try {
    return await md.sync?.("w1");
  } finally {
    opened.value.close();
  }
}

test("a spawn sync copies HQ's values even when the binary already matches", async () => {
  const w = stale();
  const res = await spawnSync(w);
  expect(res?.ok).toBe(true);
  expect(teamsOf(w).teams).toEqual(["AGX", "FRX"]);
  expect(teamsOf(w).card_team).toBe("AGX");
});

test("a spawn sync is refused with the worker, project and key when the write fails", async () => {
  const w = { ...stale(), writeFails: true };
  const res = await spawnSync(w);
  expect(res?.ok).toBe(false);
  if (res !== undefined && !res.ok)
    expect(res.error).toContain("machine w1: project devd key teams differs from HQ");
});

test("devd config set of an unchanged HQ value still repairs a drifted worker", async () => {
  const home = homeWith(hqConfig(["AGX"]));
  mkdirSync(join(home, ".devd", "locks"));
  const w1 = stale();
  const res = await run(["config", "set", "teams", '["AGX"]', "--project", "devd"], {
    home,
    clock,
    env: { DEVD_ROLE: "tl" },
    transport: workerConfigs({ w1, w2: { ...stale(), down: true } }),
  });
  expect(res.out).toContain("unchanged");
  expect(teamsOf(w1).teams).toEqual(["AGX"]);
});

const HQ_OWNS = (owns?: object) => ({
  projects: { devd: { repo: "/hq/devd", teams: ["AGX"], ...(owns === undefined ? {} : { owns }) } },
});
const ownsOf = (w: FakeWorker) => read(w).projects.devd.owns;

test("owns: HQ sets it and the worker has none, then HQ changes it", async () => {
  const w = worker({ devd: { repo: "/w/devd", teams: ["AGX"] } });
  const t = workerConfigs({ w1: w });
  const first = await syncProjectKeys(t, "w1", HQ_OWNS({ teams: ["AGX"] }));
  expect(first.mismatches).toEqual([]);
  expect(ownsOf(w)).toEqual({ teams: ["AGX"] });
  const second = await syncProjectKeys(t, "w1", HQ_OWNS({ teams: ["AGX", "FRX"] }));
  expect(second.mismatches).toEqual([]);
  expect(ownsOf(w)).toEqual({ teams: ["AGX", "FRX"] });
});

test("owns: HQ has none and the worker holds one, so the worker has none after", async () => {
  const w = worker({ devd: { repo: "/w/devd", teams: ["AGX"], owns: { teams: ["SBY"] } } });
  const res = await syncProjectKeys(workerConfigs({ w1: w }), "w1", HQ_OWNS());
  expect(res.mismatches).toEqual([]);
  expect(ownsOf(w)).toBeUndefined();
});

test("owns: a hand edit of the worker file is written back, and a second sync writes nothing", async () => {
  const w = worker({ devd: { repo: "/w/devd", teams: ["AGX"], owns: { teams: ["AGX"] } } });
  const t = workerConfigs({ w1: w });
  await syncProjectKeys(t, "w1", HQ_OWNS({ teams: ["AGX"] }));
  expect(w.writes).toBe(0);
  const edited = read(w);
  edited.projects.devd.owns = { teams: ["SBY"] };
  w.text = `${JSON.stringify(edited)}\n`;
  const fixed = await syncProjectKeys(t, "w1", HQ_OWNS({ teams: ["AGX"] }));
  expect(fixed.mismatches).toEqual([]);
  expect(ownsOf(w)).toEqual({ teams: ["AGX"] });
  expect(w.writes).toBe(1);
  await syncProjectKeys(t, "w1", HQ_OWNS({ teams: ["AGX"] }));
  expect(w.writes).toBe(1);
});

test("owns: a worker that keeps another value reports the line until it is written", async () => {
  const w = worker({ devd: { repo: "/w/devd", teams: ["AGX"], owns: { teams: ["SBY"] } } });
  w.writeFails = true;
  const res = await syncProjectKeys(workerConfigs({ w1: w }), "w1", HQ_OWNS({ teams: ["AGX"] }));
  expect(res.mismatches).toEqual([
    "machine w1: project devd key owns differs from HQ: cannot write: exit 4",
  ]);
  expect(ownsOf(w)).toEqual({ teams: ["SBY"] });
});
