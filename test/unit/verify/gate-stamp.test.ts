/** repoCommand reuses a passing pre-run (a gate-pass stamp) only when everything matches. */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import {
  argvHash,
  entryArgv,
  removeStamp,
  type Stamp,
  stampable,
  stampEnv,
  stampFile,
  type TreeState,
  type Which,
  writeStamp,
} from "../../../src/verify/gate-stamp.ts";
import { LOAD_FILE } from "../../../src/verify/load.ts";
import { OVERRUN_FILE } from "../../../src/verify/overrun.ts";
import type { Ctx } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPTS = { lint: "bash scripts/lint.sh", "test:gate": "bash scripts/test-run.sh" };
const STATE: TreeState = { head: "h1", tree: "t1", clean: true };
const ARGV: readonly [string, ...string[]] = ["bash", "scripts/lint.sh"];
const TEST_ARGV: readonly [string, ...string[]] = ["bash", "scripts/test-run.sh"];

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

/** Counts the commands started, each ending with `exit`. */
function countSpawns(exit = 0) {
  const seen: string[] = [];
  const stream = () =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.close();
      },
    });
  Reflect.set(Bun, "spawn", (cmd: string[]) => {
    seen.push(cmd.join(" "));
    return {
      pid: 2_147_483_646,
      stdout: stream(),
      stderr: stream(),
      exited: Promise.resolve(exit),
      exitCode: exit,
      signalCode: null,
      kill() {},
    };
  });
  return seen;
}

function stampFor(which: Which, over: Partial<Stamp> = {}, run: Partial<Stamp["run"]> = {}): Stamp {
  const hashes = entryArgv(which, SCRIPTS).map(argvHash);
  return {
    which,
    argv_hashes: hashes,
    state: STATE,
    setting: {
      env: {},
      command_timeout_ms: 20_000,
      test_jobs: null,
      path: "/usr/bin:/bin",
      bun_options: "",
      bun_version: Bun.version,
      executables: Object.fromEntries(
        entryArgv(which, SCRIPTS).map((a) => [
          argvHash(a),
          Bun.which(a[0] ?? "", { PATH: "/usr/bin:/bin" }) ?? "",
        ]),
      ),
    },
    run: {
      exitCode: 0,
      timedOut: false,
      signal: null,
      stdout: "",
      stderr: "",
      sampled: null,
      overrun: "unit-tier\t16.0\t15\n",
      load: "cores\t4\n",
      ...run,
    },
    ...over,
  };
}

type Setup = {
  which?: Which;
  stamp?: Stamp | null;
  state?: TreeState;
  env?: Record<string, string>;
  jobs?: number | null;
  timeout?: number;
  argv?: readonly [string, ...string[]];
  cores?: number;
};

async function attempt(o: Setup = {}) {
  const which = o.which ?? "lint";
  const root = tempDir("gate-stamp-");
  const clock = new FakeClock(1_000);
  const store = Store.open(join(root, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  if (o.stamp !== null) {
    mkdirSync(join(root, ".devd"), { recursive: true });
    writeFileSync(join(root, stampFile(which)), JSON.stringify(o.stamp ?? stampFor(which)));
  }
  const spawns = countSpawns();
  const argv = o.argv ?? (which === "lint" ? ARGV : TEST_ARGV);
  const config = RepoConfig.parse({
    lint: which === "lint" ? [...argv] : ["true"],
    test: which === "test" ? [...argv] : ["true"],
    test_report: ".devd/junit.xml",
    command_timeout_ms: o.timeout ?? 20_000,
  });
  const ctx: Ctx = {
    deps: {
      clock,
      logger: new MemoryLogger(clock),
      env: { PATH: "/usr/bin:/bin", ...o.env },
      store: store.value,
      lockDir: root,
      notice: () => {},
      treeState: async () => o.state ?? STATE,
      cores: o.cores ?? 4,
      bunVersion: async () => Bun.version,
    },
    root,
    config,
    ...(o.jobs === undefined ? {} : { jobs: o.jobs }),
  };
  const { repoCommand } = await import("../../../src/verify/verify.ts");
  const result = await repoCommand(ctx, which);
  return { result, spawns, root, ctx };
}

const selected: [string, Setup] = ["a stamp from a selected run", { which: "test", stamp: null }];

describe("a gate-pass stamp", () => {
  test("matching stamp is reused", async () => {
    const lint = await attempt();
    expect(lint.result).toBeNull();
    expect(lint.spawns).toEqual([]);
    const t = await attempt({ which: "test" });
    expect(t.result).toBeNull();
    expect(t.spawns).toEqual([]);
    // The stored overrun and load lines are the ones verify reads.
    expect(readFileSync(join(t.root, OVERRUN_FILE), "utf8")).toBe("unit-tier\t16.0\t15\n");
    expect(readFileSync(join(t.root, LOAD_FILE), "utf8")).toBe("cores\t4\n");
  });

  test("a reused test stamp is listed as a skipped test step", async () => {
    const t = await attempt({ which: "test" });
    const { fullVerdict } = await import("../../../src/verify/verify.ts");
    expect(Reflect.get(await import("../../../src/verify/verify.ts"), "fullVerdict")).toBeDefined();
    const v = await fullVerdict(t.ctx);
    expect(v.steps?.map((x) => [x.name, x.status])).toEqual([
      ["test", "skipped"],
      ["e2e", "skipped"],
    ]);
  });

  const MISMATCHES: [string, Setup][] = [
    ["a different head", { state: { ...STATE, head: "h2" } }],
    ["a different tree", { state: { ...STATE, tree: "t2" } }],
    ["a dirty or untracked file", { state: { ...STATE, clean: false } }],
    ["a changed command", { argv: ["bash", "other.sh"] }],
    ["a changed DEVD_LINT_ variable", { env: { DEVD_LINT_FULL_HISTORY: "1" } }],
    ["another PATH", { env: { PATH: "/bin" } }],
    ["a changed BUN_OPTIONS", { env: { BUN_OPTIONS: "--smol" } }],
    ["a changed command_timeout_ms", { timeout: 30_000 }],
    ["NO_STAMP", { env: { DEVD_VERIFY_NO_STAMP: "1" } }],
    ["no stamp", { stamp: null }],
  ];
  const TEST_MISMATCHES: [string, Setup][] = [
    ...["BUN", "JOBS_X", "LIMITS_CMD", "BUILD_BUN", "BINARY"].map((n): [string, Setup] => [
      `DEVD_TEST_RUN_${n}`,
      { which: "test", env: { [`DEVD_TEST_RUN_${n}`]: "x" } },
    ]),
    ["test_jobs", { which: "test", jobs: 3 }],
  ];

  test("any mismatch runs the command", async () => {
    for (const [name, setup] of [...MISMATCHES, ...TEST_MISMATCHES, selected]) {
      const r = await attempt(setup);
      expect({ name, ran: r.spawns.length }).toEqual({
        name,
        ran: name === "no stamp" || name.startsWith("a stamp") ? 1 : 1,
      });
    }
    // A stamp of the full set of settings but with another bun version is not reused either.
    const old = stampFor("lint");
    const other = { ...old, setting: { ...old.setting, bun_version: "0.0.0" } };
    expect((await attempt({ stamp: other })).spawns.length).toBe(1);
    // The injected variables do not change the key.
    expect(
      stampEnv({ DEVD_TEST_RUN_JOBS: "2", DEVD_VERIFY_PID: "1", DEVD_TEST_RUN_X: "y" }),
    ).toEqual({
      DEVD_TEST_RUN_X: "y",
    });
  });

  test("a stamp recorded under bun run is reused from a plain shell PATH", async () => {
    const stamp = stampFor("lint");
    const bunRun = {
      ...stamp,
      setting: { ...stamp.setting, path: "/w/node_modules/.bin:/node_modules/.bin:/usr/bin:/bin" },
    };
    expect((await attempt({ stamp: bunRun })).spawns).toEqual([]);
    const other = { ...stamp, setting: { ...stamp.setting, path: "/w/bin:/usr/bin:/bin" } };
    expect((await attempt({ stamp: other })).spawns.length).toBe(1);
  });

  test("stored load is judged like live load", async () => {
    // A stored run that ended over its budget on a loaded host is the load error, as live.
    const run = {
      exitCode: 1,
      stdout: "test-run: inconclusive\nover budget\n",
      stderr: "",
      sampled: 9,
    };
    const stamp = stampFor("lint", {}, { ...run, stdout: "lint FAILED: over its 60 s budget\n" });
    const r = await attempt({ stamp, cores: 4 });
    expect(r.spawns).toEqual([]);
    expect(r.result?.kind).toBe("load");
    const calm = await attempt({ stamp: { ...stamp, run: { ...stamp.run, sampled: 1 } } });
    expect(calm.spawns.length).toBe(1);
  });

  test("no stamp for a moved or failed run", () => {
    const began = STATE;
    expect(stampable(began, STATE)).toBe(true);
    expect(stampable(began, { ...STATE, head: "h2" })).toBe(false);
    expect(stampable(began, { ...STATE, tree: "t2" })).toBe(false);
    expect(stampable(began, { ...STATE, clean: false })).toBe(false);
    expect(stampable({ ...STATE, clean: false }, STATE)).toBe(false);
    // A new run deletes the old stamp when it starts, so a failed rerun leaves none.
    const root = tempDir("gate-stamp-");
    writeStamp(root, stampFor("lint"));
    expect(existsSync(join(root, stampFile("lint")))).toBe(true);
    removeStamp(root, "lint");
    expect(existsSync(join(root, stampFile("lint")))).toBe(false);
  });
});

test("bun run is taken for the script only when package.json maps it there", () => {
  expect(entryArgv("test", SCRIPTS)).toHaveLength(2);
  expect(entryArgv("test", { "test:gate": "bash other.sh" })).toEqual([
    ["bash", "scripts/test-run.sh"],
  ]);
  expect(entryArgv("lint", {})).toEqual([["bash", "scripts/lint.sh"]]);
});
