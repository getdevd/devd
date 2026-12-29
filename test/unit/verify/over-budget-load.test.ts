import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import {
  argvHash,
  readStamp,
  type Stamp,
  type TreeState,
  writeStamp,
} from "../../../src/verify/gate-stamp.ts";
import type { Ctx } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CORES = 4;
const BUSY = 6;

/** Loads the code under test inside the test: a base without it fails by assertion. */
async function loaded() {
  const mod = await import("../../../src/verify/verify.ts");
  expect(mod.overBudgetOnLoad).toBeDefined();
  expect(mod.LINT_BUDGET_S).toBeDefined();
  expect(mod.GATE_CEILING_S).toBeDefined();
  return mod;
}

type Out = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  signal: string | null;
};
const base: Out = { stdout: "", stderr: "", exitCode: 1, timedOut: false, signal: null };
const LINT_KILLED: Out = { ...base, stdout: "lint FAILED: over its 60 s budget; killed" };
const LINT_ERROR: Out = { ...LINT_KILLED, stdout: `-- biome: FAIL\n${LINT_KILLED.stdout}` };
const GATE_KILLED: Out = { ...base, stdout: "test-run FAILED:\n  the gate passed its ceiling" };

describe("budget constants", () => {
  test("lint is 60 s and the test gate ceiling is 600 s, in code and in the scripts", async () => {
    const { LINT_BUDGET_S, GATE_CEILING_S } = await loaded();
    expect(LINT_BUDGET_S).toBe(60);
    expect(GATE_CEILING_S).toBe(600);
    const lint = readFileSync(join(import.meta.dir, "../../../scripts/lint.sh"), "utf8");
    const gate = readFileSync(join(import.meta.dir, "../../../scripts/test-run.sh"), "utf8");
    expect(lint).toContain("LINT_BUDGET_S=60\n");
    expect(gate).toContain("CEILING_S=600\n");
  });
});

describe("overBudgetOnLoad", () => {
  test("an over-budget lint step with the sample above the cores is load", async () => {
    const { overBudgetOnLoad } = await loaded();
    const e = overBudgetOnLoad("lint", BUSY, LINT_KILLED, CORES);
    expect(e?.kind).toBe("load");
    expect(e && "reason" in e ? e.reason : null).toBe("load");
  });

  test("a sample at the core count is not load", async () => {
    const { overBudgetOnLoad } = await loaded();
    expect(overBudgetOnLoad("lint", CORES, LINT_KILLED, CORES)).toBeNull();
  });

  test("a step whose budget did not run out has no sample and is not load", async () => {
    const { overBudgetOnLoad } = await loaded();
    expect(overBudgetOnLoad("lint", null, LINT_KILLED, CORES)).toBeNull();
  });

  test("a lint error on a loaded host is not load", async () => {
    const { overBudgetOnLoad } = await loaded();
    const failed: Out = { ...base, stdout: "-- biome: FAIL\nlint FAILED: biome" };
    expect(overBudgetOnLoad("lint", BUSY, failed, CORES)).toBeNull();
  });

  test("an over-budget step that also reports a lint error is not load", async () => {
    const { overBudgetOnLoad } = await loaded();
    expect(overBudgetOnLoad("lint", BUSY, LINT_ERROR, CORES)).toBeNull();
  });

  test("an error in a format the code does not know is not load", async () => {
    const { overBudgetOnLoad } = await loaded();
    const odd: Out = { ...base, stdout: "tool X crashed: out of memory" };
    expect(overBudgetOnLoad("lint", BUSY, odd, CORES)).toBeNull();
  });

  test("a test gate killed at its ceiling on a loaded host is load; a failed test is not", async () => {
    const { overBudgetOnLoad } = await loaded();
    expect(overBudgetOnLoad("test", BUSY, GATE_KILLED, CORES)?.kind).toBe("load");
    const failed: Out = { ...GATE_KILLED, stderr: "(fail) math > adds" };
    expect(overBudgetOnLoad("test", BUSY, failed, CORES)).toBeNull();
  });
});

const OWN = CORES / 2;
const FOREIGN = CORES / 2 + 0.5;

describe("overBudgetOnLoad: the load at the step start", () => {
  test("a start load at or below half the cores is the step's own load", async () => {
    const { overBudgetOnLoad } = await loaded();
    expect(overBudgetOnLoad("test", BUSY, GATE_KILLED, CORES, 0.26)).toBeNull();
    expect(overBudgetOnLoad("test", BUSY, GATE_KILLED, CORES, OWN)).toBeNull();
  });

  test("a start load above half the cores is foreign load", async () => {
    const { overBudgetOnLoad } = await loaded();
    expect(overBudgetOnLoad("test", BUSY, GATE_KILLED, CORES, FOREIGN)?.kind).toBe("load");
  });

  test("a null start load keeps the old rule", async () => {
    const { overBudgetOnLoad } = await loaded();
    expect(overBudgetOnLoad("test", BUSY, GATE_KILLED, CORES, null)?.kind).toBe("load");
    expect(overBudgetOnLoad("test", CORES, GATE_KILLED, CORES, null)).toBeNull();
  });

  test("a budget-point load at or below the cores is never load", async () => {
    const { overBudgetOnLoad } = await loaded();
    for (const start of [null, 0, FOREIGN, BUSY]) {
      expect(overBudgetOnLoad("test", CORES, GATE_KILLED, CORES, start)).toBeNull();
      expect(overBudgetOnLoad("test", 1, GATE_KILLED, CORES, start)).toBeNull();
    }
  });

  test("a step that ended on a plain failure is not load, with both samples above the cores", async () => {
    const { overBudgetOnLoad } = await loaded();
    const plain: Out = { ...base, stdout: "test-run: 1 test failed\n" };
    expect(overBudgetOnLoad("test", BUSY, plain, CORES, BUSY)).toBeNull();
    expect(overBudgetOnLoad("test", null, GATE_KILLED, CORES, BUSY)).toBeNull();
  });
});

/** Replaces Bun.spawn: each start calls `onSpawn`, then the command ends with `exit` and `stdout`. */
function fakeSpawn(stdout: string, exit: number, onSpawn: () => void) {
  const stream = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        c.close();
      },
    });
  Reflect.set(Bun, "spawn", () => {
    onSpawn();
    return {
      pid: 2_147_483_646,
      stdout: stream(stdout),
      stderr: stream(""),
      exited: Promise.resolve(exit),
      exitCode: exit,
      signalCode: null,
      kill() {},
    };
  });
}

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

function openStore(root: string, clock: FakeClock) {
  const store = Store.open(join(root, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  return store.value;
}

describe("repoCommand: the load at the step start", () => {
  /**
   * Runs the test step; the fake reader returns `start` first, then `atBudget`. The step runs
   * `runMs` of fake time against a budget of 10 s and ends with `stdout` and exit 1.
   */
  async function live(
    start: number,
    atBudget: number,
    runMs = 11_000,
    stdout = GATE_KILLED.stdout,
  ) {
    const { repoCommand } = await loaded();
    const root = tempDir("over-budget-load-");
    const clock = new FakeClock(1_000);
    const events: string[] = [];
    const values = [start, atBudget];
    fakeSpawn(stdout, 1, () => {
      events.push("spawn");
      clock.advance(runMs);
    });
    const ctx: Ctx = {
      deps: {
        clock,
        logger: new MemoryLogger(clock),
        env: { PATH: "/usr/bin:/bin", DEVD_VERIFY_NO_STAMP: "1" },
        store: openStore(root, clock),
        lockDir: root,
        notice: () => {},
        cores: CORES,
        budgetsS: { lint: 10, test: 10 },
        loadAverage: () => {
          events.push("read");
          return values.shift() ?? 0;
        },
      },
      root,
      config: RepoConfig.parse({
        lint: ["true"],
        test: ["bash", "scripts/test-run.sh"],
        test_report: ".devd/junit.xml",
        command_timeout_ms: 20_000,
      }),
    };
    const result = await repoCommand(ctx, "test");
    return { result, events };
  }

  test("a low start load and a high budget-point load is not host-loaded", async () => {
    const r = await live(0.26, BUSY);
    expect(r.events.slice(0, 2)).toEqual(["read", "spawn"]);
    expect(r.result?.kind).toBe("tests-failed");
  });

  test("a high load at both points is host-loaded", async () => {
    const r = await live(BUSY, BUSY);
    expect(r.events.slice(0, 2)).toEqual(["read", "spawn"]);
    expect(r.result?.kind).toBe("load");
  });

  test("a step that ends exactly at or under its budget is not host-loaded", async () => {
    const plain = "test-run: 1 test failed\n";
    // The budget timer fires at exactly 10 s; the step ended without an overrun line.
    const exact = await live(BUSY, BUSY, 10_000, plain);
    expect(exact.events).toEqual(["read", "spawn", "read"]);
    expect(exact.result?.kind).toBe("tests-failed");
    // Under the budget the timer never fires: there is no budget-point read at all.
    const under = await live(BUSY, BUSY, 9_999, plain);
    expect(under.events).toEqual(["read", "spawn"]);
    expect(under.result?.kind).toBe("tests-failed");
  });
});

describe("a stamped replay: the load at the step start", () => {
  const STATE: TreeState = { head: "h1", tree: "t1", clean: true };
  const ARGV = ["bash", "scripts/lint.sh"];

  /** Writes and reads back a lint stamp with the given run fields, then replays it. */
  async function replay(run: Partial<Stamp["run"]>) {
    const { repoCommand } = await loaded();
    const root = tempDir("over-budget-load-");
    const clock = new FakeClock(1_000);
    const hash = argvHash(ARGV);
    writeStamp(root, {
      which: "lint",
      argv_hashes: [hash],
      state: STATE,
      setting: {
        env: {},
        command_timeout_ms: 20_000,
        test_jobs: null,
        path: "/usr/bin:/bin",
        bun_options: "",
        bun_version: Bun.version,
        executables: { [hash]: Bun.which("bash", { PATH: "/usr/bin:/bin" }) ?? "" },
      },
      run: {
        exitCode: 1,
        timedOut: false,
        signal: null,
        stdout: "lint FAILED: over its 60 s budget; killed\n",
        stderr: "",
        sampled: BUSY,
        overrun: "",
        load: "",
        ...run,
      },
    });
    expect(readStamp(root, "lint")?.run.startSampled).toEqual(run.startSampled);
    let spawns = 0;
    // A stored run that did not pass is not reused: the command runs, and this one passes.
    fakeSpawn("", 0, () => {
      spawns += 1;
    });
    const ctx: Ctx = {
      deps: {
        clock,
        logger: new MemoryLogger(clock),
        env: { PATH: "/usr/bin:/bin" },
        store: openStore(root, clock),
        lockDir: root,
        notice: () => {},
        treeState: async () => STATE,
        cores: CORES,
        bunVersion: async () => Bun.version,
      },
      root,
      config: RepoConfig.parse({
        lint: ARGV,
        test: ["true"],
        test_report: ".devd/junit.xml",
        command_timeout_ms: 20_000,
      }),
    };
    const result = await repoCommand(ctx, "lint");
    return { result, spawns };
  }

  test("a low start load replays as not host-loaded", async () => {
    const r = await replay({ startSampled: 0.26 });
    expect(r.result).toBeNull();
    expect(r.spawns).toBe(1);
  });

  test("a high start load replays as host-loaded", async () => {
    const r = await replay({ startSampled: BUSY });
    expect(r.result?.kind).toBe("load");
    expect(r.spawns).toBe(0);
  });

  test("a stamp without the field replays by the old rule", async () => {
    const r = await replay({});
    expect(r.result?.kind).toBe("load");
    expect(r.spawns).toBe(0);
  });
});
