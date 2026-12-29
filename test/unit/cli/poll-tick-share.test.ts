import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as gateCheck from "../../../src/poll/gate-drift.ts";
import * as loginCheck from "../../../src/poll/login-check.ts";
import * as pruning from "../../../src/sessions/prune.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T = 100 * 24 * 60 * 60_000;
const SEC = 1000;
const HOUR = 3_600_000;
/** Eligible rows: gone Engineers whose process ended, each one a unit of the tick's row work. */
const ROWS = 10;
/** More rows, each cheap, for the case where one row crosses the held-back time. */
const MANY_ROWS = 20;
/** The fake time one row costs in the injected slow work. */
const ROW_COST_MS = 45 * SEC;
/** The tick takes no new row after 45 s (TICK_ROWS_BUDGET_MS): a row of 45 s is the only one that starts. */
const FITS = 1;
/** More rows than one pass has act lookups for. */
const CAP_ROWS = 60;
/** More gone sessions than one pass reads the exits of (3 batches of 100); every 5th ended recently. */
const EXIT_SESSIONS = 350;
const RECENT_EVERY = 5;
/** Where the faked scan says its exit read ended. */
const CURSOR_AFTER = "g9";
/** The most act lookups one pass makes. */
const TICK_ACT_LOOKUPS_PER_PASS = 40;

afterEach(() => {
  mock.restore();
});

const CONFIG: Config = { claude_model: "m", machines: {}, projects: { p1: { repo: "/r/o/one" } } };

/** Seeds the sessions of `setup` so that the poll runs the real scan: which ones ended recently. */
type RealScan = { readonly recent: (i: number) => boolean };

function setup(count = ROWS, real?: RealScan, twoProjects = false) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const config: Config = twoProjects
    ? { ...CONFIG, projects: { ...CONFIG.projects, p2: { repo: "/r/o/two" } } }
    : CONFIG;
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(T);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const seed = opened.value;
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < count; i++) {
    const id = real === undefined ? `g${i}` : `g${String(i).padStart(3, "0")}`;
    seed.insertSession({
      session_id: id,
      name: `eng:A-${i}`,
      role: "engineer",
      card_id: `A-${i}`,
      project: "p1",
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/nonexistent",
      status: "gone",
      started_at: 1,
    });
    // A card In Review holds its Engineer: the pass looks at the row and resumes nothing.
    seed.setCardStage(`A-${i}`, "todo", "in_review", "seed", { connection: "c" });
    // The act key of a row names this event.
    // With the real scan, a session that did not end recently is left out of the rows.
    if (real !== undefined && !real.recent(i)) clock.advance(-48 * HOUR);
    seed.appendEvent("session.exit", { session: id, name: `eng:A-${i}`, reason: null });
    clock.advance(T - clock.now());
    rows.push({
      card_id: `A-${i}`,
      machine: "hq",
      project: "p1",
      role: "engineer",
      session_id: id,
      attention: "gone",
      exit_reason: null,
      unread_count: 0,
    });
  }
  seed.close();
  const none = { exitCode: 0, stdout: "{}", stderr: "" };
  const scanArgs: unknown[][] = [];
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: (c) => (c === "claude" ? "/bin/claude" : null),
    probe: fakeProbe(),
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        ...(real === undefined
          ? {
              scan: async (project, after, batches, carry) => {
                scanArgs.push(
                  carry?.length ? [project, after, batches, carry] : [project, after, batches],
                );
                const out = { rows, exit_next: CURSOR_AFTER, exit_batches: 1 };
                return { exitCode: 0, stdout: JSON.stringify(out), stderr: "" };
              },
            }
          : {}),
        raiseCap: async () => none,
        spawn: async () => none,
      },
    },
  };
  const dbPath = join(home, ".devd", "devd.db");
  const read = <R>(f: (s: Store) => R): R => {
    const r = Store.open(dbPath, new FakeClock(T));
    if (!r.ok) throw new Error(r.error.kind);
    try {
      return f(r.value);
    } finally {
      r.value.close();
    }
  };
  return { deps, clock, read, scanArgs, rows, err: () => err };
}

/** Injects the slow work: each row's first store read costs `cost` ms of the fake clock. */
function slowRows(t: ReturnType<typeof setup>, cost: number) {
  const ran: string[] = [];
  const resumed: string[] = [];
  spyOn(Store.prototype, "resumeGaveUp").mockImplementation(function (this: Store, id: string) {
    // A row may ask more than once; only its first read is the slow unit.
    if (resumed.includes(id)) return false;
    resumed.push(id);
    t.clock.advance(cost);
    return false;
  });
  spyOn(loginCheck, "checkLogins").mockImplementation(async () => {
    ran.push("login check");
  });
  spyOn(pruning, "pruneSessions").mockImplementation(async () => {
    ran.push("session prune");
    return { ids: [], olderThan: "" };
  });
  spyOn(gateCheck, "runGateCheck").mockImplementation(async () => {
    ran.push("gate check");
  });
  return { ran, resumed };
}

describe("devd poll keeps time for the stages after a slow tick", () => {
  test("the rows stop at the held-back time and the login, prune and gate stages each run", async () => {
    const t = setup();
    const { ran, resumed } = slowRows(t, ROW_COST_MS);
    const started = t.clock.now();
    const code = await main(["poll"], t.deps);
    // Exactly the rows that fit before the held-back time ran; the others wait for the next pass.
    expect(resumed).toHaveLength(FITS);
    expect(ROWS - resumed.length).toBe(ROWS - FITS);
    expect(ran).toEqual(["login check", "session prune", "gate check"]);
    expect(t.read((s) => s.eventsOfKind("poll.deferred"))).toHaveLength(0);
    expect(t.err()).not.toContain("deferred to the next poll");
    expect(t.clock.now() - started).toBeLessThan(150 * SEC);
    expect(code).toBe(0);
  });

  test("a row that starts before the held-back time and ends inside it is the last one, and the three stages still run", async () => {
    const t = setup(MANY_ROWS);
    // 10 s a row: rows start at 0, 10 ... 40 s, and the 5th ends at 50 s.
    const { ran, resumed } = slowRows(t, 10 * SEC);
    const started = t.clock.now();
    const code = await main(["poll"], t.deps);
    expect(resumed).toHaveLength(5);
    expect(MANY_ROWS - resumed.length).toBe(15);
    expect(t.clock.now() - started).toBe(50 * SEC);
    expect(ran).toEqual(["login check", "session prune", "gate check"]);
    expect(t.read((s) => s.eventsOfKind("poll.deferred"))).toHaveLength(0);
    expect(code).toBe(0);
  });

  test("a pass makes no more act lookups than its cap, the rows it left go first in the next pass, and the three stages run each time", async () => {
    const t = setup(CAP_ROWS);
    expect(typeof Reflect.get(Store.prototype, "hasTickActAfter")).toBe("function");
    const lookups = spyOn(Store.prototype, "hasTickActAfter");
    const first = slowRows(t, 1);
    expect(await main(["poll"], t.deps)).toBe(0);
    expect(lookups).toHaveBeenCalledTimes(TICK_ACT_LOOKUPS_PER_PASS);
    expect(first.ran).toEqual(["login check", "session prune", "gate check"]);
    // The scan got the whole allowance of exit batches.
    expect(t.scanArgs).toEqual([["p1", "", 3]]);
    const firstRows = [...first.resumed];
    expect(firstRows.length).toBeLessThan(CAP_ROWS);
    // Rows wait: their sessions are carried to the next pass, and the cursor moves on.
    const all = Array.from({ length: CAP_ROWS }, (_, i) => `g${i}`);
    const waiting = all.filter((id) => !firstRows.includes(id)).sort();
    expect(waiting.length).toBeGreaterThan(0);
    expect(t.read((x) => x.eventsOfKind("tick.exit-cursor")).map((e) => e.data.carry)).toEqual([
      { p1: waiting },
    ]);
    mock.restore();
    // An hour later, so the hourly prune is due again.
    t.clock.advance(2 * 60 * 60 * SEC);
    const lookups2 = spyOn(Store.prototype, "hasTickActAfter");
    const second = slowRows(t, 1);
    expect(await main(["poll"], t.deps)).toBe(0);
    expect(lookups2.mock.calls.length).toBeLessThanOrEqual(TICK_ACT_LOOKUPS_PER_PASS);
    expect(second.ran).toEqual(["login check", "session prune", "gate check"]);
    // The rows the first pass left come before the ones it served, and every row ran in two passes.
    expect(second.resumed.slice(0, CAP_ROWS - firstRows.length).sort()).toEqual(
      Array.from({ length: CAP_ROWS }, (_, i) => `g${i}`)
        .filter((id) => !firstRows.includes(id))
        .sort(),
    );
    expect(new Set([...firstRows, ...second.resumed]).size).toBe(CAP_ROWS);
    // The second pass asked for the carried sessions with the cursor.
    expect(t.scanArgs[1]).toEqual(["p1", CURSOR_AFTER, 3, waiting]);
    // A pass whose slice leaves no row waiting moves the cursor to the end of its read.
    mock.restore();
    t.clock.advance(2 * 60 * 60 * SEC);
    t.rows.length = 10;
    slowRows(t, 1);
    expect(await main(["poll"], t.deps)).toBe(0);
    expect(t.read((x) => x.eventsOfKind("tick.exit-cursor")).map((e) => e.data.carry)).toEqual([
      { p1: waiting },
      { p1: all.filter((id) => !second.resumed.includes(id)).sort() },
      { p1: [] },
    ]);
  });

  test("with the real scan, two passes read the exits of every gone session and serve every eligible one, within the caps", async () => {
    // 70 of the 350 sessions ended recently: more than the 40 lookups of a pass.
    const t = setup(EXIT_SESSIONS, { recent: (i) => i % RECENT_EVERY === 0 });
    expect(typeof Reflect.get(Store.prototype, "latestExitTimes")).toBe("function");
    const all = Array.from({ length: EXIT_SESSIONS }, (_, i) => `g${String(i).padStart(3, "0")}`);
    const read = new Set<string>();
    const served = new Set<string>();
    const batches: number[] = [];
    const lookupsOf: number[] = [];
    for (let pass = 0; pass < 2; pass++) {
      mock.restore();
      t.clock.advance(2 * 60 * 60 * SEC);
      const reads = spyOn(Store.prototype, "latestExitTimes");
      const lookups = spyOn(Store.prototype, "hasTickActAfter");
      const run = slowRows(t, 1);
      expect(await main(["poll"], t.deps)).toBe(0);
      expect(run.ran).toEqual(["login check", "session prune", "gate check"]);
      batches.push(reads.mock.calls.length);
      lookupsOf.push(lookups.mock.calls.length);
      for (const call of reads.mock.calls) for (const id of call[0]) read.add(id);
      for (const id of run.resumed) served.add(id);
    }
    // The first pass reads 3 batches of 100 and uses all 40 lookups; the second reads the rest.
    expect(batches).toEqual([3, 1]);
    expect(lookupsOf[0]).toBe(TICK_ACT_LOOKUPS_PER_PASS);
    expect(lookupsOf[1]).toBeLessThanOrEqual(TICK_ACT_LOOKUPS_PER_PASS);
    // Every gone session had its exit read in the two passes, and every eligible one was served.
    expect([...read].sort()).toEqual(all);
    const want = all.filter((_, i) => i % RECENT_EVERY === 0);
    expect([...served].sort()).toEqual(want);
  });

  test("with two projects the one that scans first changes each pass, even when no cursor moves", async () => {
    const t = setup(3, undefined, true);
    for (let pass = 0; pass < 3; pass++) {
      mock.restore();
      t.clock.advance(2 * 60 * 60 * SEC);
      slowRows(t, 1);
      expect(await main(["poll"], t.deps)).toBe(0);
    }
    expect(t.scanArgs.map((a) => a[0])).toEqual(["p1", "p2", "p2", "p1", "p1", "p2"]);
    expect(t.read((x) => x.eventsOfKind("tick.exit-cursor")).map((e) => e.data.turn)).toEqual([
      1, 2, 3,
    ]);
  });

  test("over a run of slow passes no eligible row waits for ever", async () => {
    const t = setup();
    const seen = new Set<string>();
    const passes = Math.ceil(ROWS / FITS) + 1;
    for (let pass = 0; pass < passes; pass++) {
      mock.restore();
      t.clock.advance(2 * 60 * 60 * SEC);
      const run = slowRows(t, ROW_COST_MS);
      expect(await main(["poll"], t.deps)).toBe(0);
      expect(run.ran).toEqual(["login check", "session prune", "gate check"]);
      for (const id of run.resumed) seen.add(id);
    }
    expect([...seen].sort()).toEqual(Array.from({ length: ROWS }, (_, i) => `g${i}`).sort());
  });
});
