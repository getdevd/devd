/**
 * scripts/test-run.sh, the test gate, on fake test trees (part 4 of 5; the helpers are in
 * test/helpers/test-run-fixture.ts). The cases run at once: each has its own root and its own
 * system temp dir, and every case proves the gate removes its run root when it ends.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startedIn, stillRunning } from "../../helpers/proc.ts";
import {
  awaitReady,
  caseDir,
  gate,
  loadCounter,
  lockFile,
  QUICK_S,
  sessionChild,
  TEST_MS,
  UNIT_OK,
} from "../../helpers/test-run-fixture.ts";

describe("scripts/test-run.sh: foreign busy cores, not host load", () => {
  /** The verify process of the fixtures: the root of the own tree. */
  const ROOT_PID = 1000;
  /** Ticks one core has in the 10 s window of an admission sample (HZ 100, 4 cores: 4000 in all). */
  const WINDOW = 1000;
  const CORES = 4;

  type Proc = {
    readonly pid: number;
    readonly ppid: number;
    readonly comm?: string;
    readonly utime?: number;
    readonly stime?: number;
    readonly cutime?: number;
    readonly cstime?: number;
  };

  /** A raw snapshot: the cpu line of /proc/stat, then one /proc/<pid>/stat line for each process. */
  function snapshot(busy: number, window: number, procs: readonly Proc[]): string {
    const total = window * CORES;
    const cpu = `cpu  ${busy} 0 0 ${total - busy} 0 0 0 0 0 0\n`;
    const lines = procs.map(
      (p) =>
        `${p.pid} (${p.comm ?? "proc"}) S ${p.ppid} ${p.pid} 0 0 0 0 0 0 0 0 ` +
        `${p.utime ?? 0} ${p.stime ?? 0} ${p.cutime ?? 0} ${p.cstime ?? 0} 20 0 1 0 100 0 0\n`,
    );
    return cpu + lines.join("");
  }

  /**
   * The environment that feeds the gate these snapshots, one for each run of the snapshot
   * command (the last repeats). The window is in the snapshots' CPU totals, so no clock moves it.
   */
  function snapshots(texts: readonly string[]): Record<string, string> {
    const dir = caseDir();
    for (const [i, t] of texts.entries()) writeFileSync(join(dir, `snap-${i + 1}`), t);
    const counter = join(dir, "n");
    const cmd =
      `c=$(cat "${counter}" 2>/dev/null || echo 0); c=$((c+1)); echo $c > "${counter}"; ` +
      `[ $c -gt ${texts.length} ] && c=${texts.length}; cat "${join(dir, "snap-")}$c"`;
    return { DEVD_TEST_RUN_SNAP_CMD: cmd, DEVD_VERIFY_PID: String(ROOT_PID) };
  }

  /** A fake clock on a file; the gate's waits move it, so a refusal takes no real time. */
  function fakeClock(): { env: Record<string, string>; file: string } {
    const dir = caseDir();
    const file = join(dir, "clock-ms");
    writeFileSync(file, "1000000\n");
    const now = join(dir, "now");
    const sleep = join(dir, "sleep");
    writeFileSync(now, `#!/bin/sh\ncat "${file}"\n`);
    writeFileSync(sleep, `#!/bin/sh\necho $(( $(cat "${file}") + $1 * 1000 )) > "${file}"\n`);
    chmodSync(now, 0o755);
    chmodSync(sleep, 0o755);
    return { env: { DEVD_TEST_RUN_ADMIT_CLOCK: now, DEVD_TEST_RUN_SLEEP: sleep }, file };
  }

  /** A pair of admission snapshots: `busy` ticks in a 10 s window, with `procs` at the end. */
  function pair(busy: number, before: readonly Proc[], after: readonly Proc[]): string[] {
    return [snapshot(0, 0, before), snapshot(busy, WINDOW, after)];
  }

  const foreign = (utime: number, comm = "claude"): Proc => ({ pid: 2000, ppid: 1, comm, utime });
  /** The own tree: the root, a live child, and a grandchild the child reaped (in its cutime). */
  const ownTree = (k: number): Proc[] => [
    { pid: ROOT_PID, ppid: 1, comm: "devd", utime: 100 + 400 * k },
    {
      pid: 1001,
      ppid: ROOT_PID,
      comm: "bun",
      utime: 100 + 500 * k,
      stime: 50 + 300 * k,
      cutime: 1000 * k,
      cstime: 600 * k,
    },
  ];

  // A first sample as long as the window never widens, so each try takes one pair of snapshots.
  const ADMIT_ENV = {
    DEVD_TEST_RUN_CORES: String(CORES),
    DEVD_TEST_RUN_ADMIT_WAIT: "20",
    DEVD_TEST_RUN_ADMIT_SHORT: "10",
  };
  /** No real wait in the admission sample: the window is in the snapshots. */
  const NO_WAIT = { DEVD_TEST_RUN_ADMIT_WINDOW: "0" };

  async function admission(texts: readonly string[], extra: Record<string, string> = {}) {
    return gate({
      files: UNIT_OK,
      env: { ...ADMIT_ENV, ...snapshots(texts), ...fakeClock().env, ...extra },
    });
  }

  /** The start second of each admission sample. */
  const starts = (out: string) =>
    [...out.matchAll(/admission: sample \d+ starts at ([\d.]+) s/g)].map((m) => m[1]);

  // Between the two snapshots of a pair: own tree +2800 ticks, foreign +800, 3600 busy of 4000.
  const OWN_AND_FOREIGN = [
    snapshot(0, 0, [...ownTree(0), foreign(0)]),
    snapshot(3600, WINDOW, [...ownTree(1), foreign(800)]),
  ];

  const END_PAIR = [snapshot(0, 0, []), snapshot(0, WINDOW, [])];

  test.concurrent(
    "3.6 busy cores, 2.8 of them the verify tree (a reaped grandchild counted once), is admitted on try 1",
    async () => {
      const r = await admission([...OWN_AND_FOREIGN, ...END_PAIR]);
      expect(r.out).toContain(
        "admission: foreign busy 0.800 of 4 cores, own tree 2.800, admitted on try 1",
      );
      expect(r.out).not.toContain("host loaded");
      expect(r.code).toBe(0);
      expect(r.bunArgs.length).toBeGreaterThan(0);
    },
    TEST_MS,
  );

  test.concurrent(
    "3.6 busy cores with no own tree is refused after 2 tries, 30 s apart, and the test phase does not run",
    async () => {
      const pairs = Array.from({ length: 2 }, () =>
        pair(3600, [foreign(0)], [foreign(3600)]),
      ).flat();
      const r = await admission(pairs);
      expect(starts(r.out)).toEqual(["0.0", "30.0"]);
      expect(r.out).toContain("foreign busy 3.600 of 4 cores, 40.0 s of admission");
      expect(r.code).toBe(3);
      expect(r.bunArgs).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "an unreadable /proc/stat falls back to the load-average rule, and the report says so",
    async () => {
      const ok = await gate({
        files: UNIT_OK,
        env: {
          ...ADMIT_ENV,
          DEVD_TEST_RUN_ADMIT_WAIT: "0",
          DEVD_TEST_RUN_SNAP_CMD: "false",
          DEVD_TEST_RUN_LOAD: "1",
        },
      });
      expect(ok.out).toContain("load-average rule");
      expect(ok.code).toBe(0);
      const busy = await gate({
        files: UNIT_OK,
        env: {
          ...ADMIT_ENV,
          DEVD_TEST_RUN_ADMIT_WAIT: "0",
          DEVD_TEST_RUN_SNAP_CMD: "false",
          DEVD_TEST_RUN_LOAD: "9",
        },
      });
      expect(busy.out).toContain("load-average rule");
      expect(busy.code).toBe(3);
    },
    TEST_MS,
  );

  test.concurrent(
    "the report gives wait and run seconds, load and pressure at start and finish, own and foreign busy cores, and the cap",
    async () => {
      const pressure = join(caseDir(), "pressure");
      writeFileSync(pressure, "some avg10=1.50 avg60=0.40 avg300=0.10 total=5\nfull avg10=0.00\n");
      const loadFile = join(caseDir(), "load.tsv");
      const load = join(caseDir(), "n");
      const r = await gate({
        files: UNIT_OK,
        env: {
          ...ADMIT_ENV,
          ...NO_WAIT,
          ...snapshots([...OWN_AND_FOREIGN, ...OWN_AND_FOREIGN]),
          DEVD_TEST_RUN_LOAD_CMD: loadCounter(load, "1.2", "3.4", 1),
          DEVD_TEST_RUN_PRESSURE_FILE: pressure,
          DEVD_TEST_LOAD_FILE: loadFile,
          DEVD_TEST_RUN_JOBS: "3",
        },
      });
      expect(r.code).toBe(0);
      expect(r.out).toContain("load: load average 1.2 at test start, 3.4 at finish");
      expect(r.out).toContain("cpu pressure some avg10=1.50");
      expect(r.out).toContain(
        "foreign busy cores 0.800 at admission, 0.800 over the test phase (own tree 2.800)",
      );
      expect(r.out).toContain("cap 3");
      const rows: Record<string, string> = {};
      for (const line of readFileSync(loadFile, "utf8").trim().split("\n")) {
        const [key = "", value = ""] = line.split("\t");
        rows[key] = value;
      }
      expect(rows).toMatchObject({
        rule: "foreign busy cores",
        cores: "4",
        load_start: "1.2",
        load_end: "3.4",
        own_load: "2.800",
        foreign_admission: "0.800",
        foreign_test: "0.800",
        cap: "3",
      });
      expect(rows.gate_wait_s).toMatch(/^\d+\.\d$/);
      expect(rows.run_s).toMatch(/^\d+\.\d$/);
      expect(rows).not.toHaveProperty("slowest");
    },
    TEST_MS,
  );

  test.concurrent(
    "a missing pressure file is recorded as unavailable and changes no decision",
    async () => {
      const r = await gate({
        files: UNIT_OK,
        env: {
          ...ADMIT_ENV,
          ...NO_WAIT,
          ...snapshots([...OWN_AND_FOREIGN, ...OWN_AND_FOREIGN]),
          DEVD_TEST_RUN_PRESSURE_FILE: join(caseDir(), "none"),
        },
      });
      expect(r.out).toContain("cpu pressure unavailable at start, unavailable at finish");
      expect(r.code).toBe(0);
    },
    TEST_MS,
  );

  describe("finish", () => {
    // Real clock and real deadlines: the hanging files are killed by the gate's own
    // supervision. The admission window is in the snapshots, so it costs no time.
    /** Two named files that hang until their 1 s budgets kill them: two kills. */
    function twoKills() {
      return {
        files: {
          ...UNIT_OK,
          // hygiene-allow real-deadline: the child hangs until the gate kills it.
          "test/integration/hang1.test.ts": "sleep 1000\n",
          // hygiene-allow real-deadline: the child hangs until the gate kills it.
          "test/integration/hang2.test.ts": "sleep 1000\n",
        },
        budgets: { "hang1.test.ts": 1, "hang2.test.ts": 1 },
        // Named files have no ceiling, so each budget is the kill limit.
        args: ["test/integration/hang1.test.ts", "test/integration/hang2.test.ts"],
      };
    }
    /** The test phase: 100 s of 4 cores, `busy` ticks, `own` of them in the verify tree. */
    function phasePair(busy: number, own: number): string[] {
      return [
        snapshot(0, 0, [{ pid: 1001, ppid: ROOT_PID, utime: 0 }]),
        snapshot(busy, 25_000, [{ pid: 1001, ppid: ROOT_PID, utime: own }]),
      ];
    }
    // Admission is the first pair: an idle host; then the phase pair.
    const idlePair = [snapshot(0, 0, []), snapshot(0, WINDOW, [])];
    const env = (texts: readonly string[], load: string[]) => ({
      DEVD_GATE_LOCK: lockFile(),
      DEVD_TEST_RUN_CORES: String(CORES),
      DEVD_TEST_RUN_ADMIT_WINDOW: "0",
      ...snapshots(texts),
      DEVD_TEST_RUN_LOAD_CMD: loadCounter(join(caseDir(), "n"), load[0] ?? "0", load[1] ?? "0", 1),
    });

    /** 3.9 busy cores over the phase, 3.0 of them the gate's own children; load 1.0 then 3.9. */
    const caseA = () => ({
      ...twoKills(),
      env: env([...idlePair, ...phasePair(97_500, 75_000)], ["1.0", "3.9"]),
    });

    test.concurrent(
      "two files killed at 3.9 busy cores of which 3.0 is the gate's own children is exit 1, not host-loaded",
      async () => {
        const r = await gate(caseA());
        expect(r.out).toContain("hang2.test.ts was killed at its 1 s deadline");
        expect(r.out).toContain("load average 1.0 at test start, 3.9 at finish");
        expect(r.out).toContain("foreign busy cores 0.000 at admission, 0.900 over the test phase");
        expect(r.out).not.toContain("inconclusive");
        expect(r.code).toBe(1);
      },
      TEST_MS,
    );

    test.concurrent(
      "the same kills with 3.0 busy cores of foreign load is exit 3",
      async () => {
        const r = await gate({
          ...twoKills(),
          env: env([...idlePair, ...phasePair(75_000, 0)], ["1.0", "1.0"]),
        });
        expect(r.out).toContain("inconclusive: machine busy (foreign busy 3.000 cores on 4 cores)");
        expect(r.code).toBe(3);
      },
      TEST_MS,
    );

    test.concurrent(
      "a failed test at high load is exit 1, even with a killed file",
      async () => {
        const kills = twoKills();
        const r = await gate({
          files: { ...kills.files, "test/integration/a-bad.test.ts": "exit 1\n" },
          budgets: { ...kills.budgets, "a-bad.test.ts": QUICK_S },
          args: [...kills.args, "test/integration/a-bad.test.ts"],
          env: env([...idlePair, ...phasePair(75_000, 0)], ["1.0", "1.0"]),
        });
        expect(r.out).not.toContain("inconclusive");
        expect(r.code).toBe(1);
      },
      TEST_MS,
    );

    test.concurrent(
      "a file over its budget with no kill is not reclassified at high foreign load",
      async () => {
        const r = await gate({
          // hygiene-allow real-deadline: the file takes this long on purpose; its budget is 0.4 s and it ends well before the ceiling.
          files: { ...UNIT_OK, "test/integration/slow.test.ts": "sleep 0.6\n" },
          budgets: { "slow.test.ts": 0.4 },
          env: env([...idlePair, ...phasePair(75_000, 0)], ["1.0", "1.0"]),
        });
        expect(r.out).toContain("over budget: test/integration/slow.test.ts");
        expect(r.out).not.toContain("was killed");
        expect(r.out).not.toContain("inconclusive");
        expect(r.code).toBe(0);
      },
      TEST_MS,
    );

    test.concurrent(
      "mutation: the old raw end-load rule returns exit 3 on the first case, so the case catches it",
      async () => {
        const mutated = await gate({
          ...caseA(),
          scriptEdit: (script) => {
            const line = "busy=$phase_foreign # decision-input";
            expect(script).toContain(line);
            return script.replace(line, "busy=$load_end # decision-input");
          },
        });
        expect(mutated.code).toBe(3);
      },
      TEST_MS,
    );
  });

  describe("the test-tier cap", () => {
    const seen = (r: { bunArgs: readonly string[] }) => r.bunArgs.join("\n");

    test.concurrent(
      "unit workers default to one concurrent test; explicit caps still win",
      async () => {
        const runs = [undefined, "", "3"].map((v) =>
          gate({ files: UNIT_OK, env: v === undefined ? {} : { DEVD_TEST_RUN_JOBS: v } }),
        );
        const [unset, empty, three] = await Promise.all(runs).finally(() =>
          Promise.allSettled(runs),
        );
        expect(seen(unset ?? { bunArgs: [] })).toContain("--max-concurrency=1");
        expect(seen(unset ?? { bunArgs: [] })).toContain("--parallel=4");
        expect(seen(empty ?? { bunArgs: [] })).toContain("--max-concurrency=1");
        expect(seen(three ?? { bunArgs: [] })).not.toContain("--max-concurrency=1");
        expect(seen(three ?? { bunArgs: [] })).toContain("--max-concurrency=3");
        expect(three?.out).toContain("cap 3");
        expect(unset?.out).toContain("cap unset");
      },
      TEST_MS,
    );

    test.concurrent(
      "integration files retain default concurrency and explicit overrides",
      async () => {
        const files = { "test/integration/a.test.ts": "exit 0\n" };
        const runs = [undefined, "", "3"].map((v) =>
          gate({
            files,
            budgets: { "a.test.ts": QUICK_S },
            env: v === undefined ? {} : { DEVD_TEST_RUN_JOBS: v },
          }),
        );
        const [unset, empty, three] = await Promise.all(runs).finally(() =>
          Promise.allSettled(runs),
        );
        expect(seen(unset ?? { bunArgs: [] })).not.toContain("max-concurrency");
        expect(seen(empty ?? { bunArgs: [] })).not.toContain("max-concurrency");
        expect(seen(three ?? { bunArgs: [] })).toContain("--max-concurrency=3");
        for (const r of [unset, empty, three]) expect(r?.code).toBe(0);
      },
      TEST_MS,
    );

    test.concurrent(
      "a value that is not a positive integer is refused with exit 2 and the setting name",
      async () => {
        const runs = ["0", "-2", "many", "1.5"].map((v) =>
          gate({ files: UNIT_OK, env: { DEVD_TEST_RUN_JOBS: v } }),
        );
        const results = await Promise.all(runs).finally(() => Promise.allSettled(runs));
        for (const r of results) {
          expect(r.code).toBe(2);
          expect(r.out).toContain("DEVD_TEST_RUN_JOBS");
          expect(r.bunArgs).toEqual([]);
        }
      },
      TEST_MS,
    );
  });
});

describe("scripts/test-run.sh: limits from the repo config", () => {
  const cls = { unit_s: 15, integration_s: 40, total_s: 60, ceiling_s: 70 };
  const withGate = (gateClasses: unknown) => ({
    lint: ["true"],
    test: ["true"],
    test_report: "junit.xml",
    verify: { gate: gateClasses },
  });
  const report = (cores: string, config?: unknown) =>
    gate({
      files: UNIT_OK,
      config: config ?? withGate(undefined),
      env: { DEVD_TEST_RUN_CORES: cores },
    });

  test.concurrent(
    "with no verify.gate the targets are the built-in ones: 8 cores 15, 130, 400, 600; 4 cores the same",
    async () => {
      const runs = [
        gate({ files: UNIT_OK, env: { DEVD_TEST_RUN_CORES: "8" } }),
        gate({ files: UNIT_OK, env: { DEVD_TEST_RUN_CORES: "4" } }),
        report("8"),
        report("4"),
      ];
      const [eight, four, eightCfg, fourCfg] = await Promise.all(runs).finally(() =>
        Promise.allSettled(runs),
      );
      for (const r of [eight, eightCfg]) {
        expect(r?.out).toMatch(/total: [\d.]+ s \(target 400 s;/);
        expect(r?.out).toContain("ceiling: 600 s");
      }
      for (const r of [four, fourCfg]) {
        expect(r?.out).toMatch(/total: [\d.]+ s \(target 400 s;/);
        expect(r?.out).toContain("ceiling: 600 s");
      }
    },
    TEST_MS,
  );

  test.concurrent(
    "a config ceiling arms the watchdog: a run that never ends is stopped and its children swept",
    async () => {
      // A clock that never moves: no deadline falls due. The ceiling's timer is injected: it
      // falls due once both hanging children have written their markers, so the run never depends on
      // how fast the child starts on a loaded host. It also ends when the gate has ended.
      const dir = caseDir();
      const [ingroup, session] = [join(dir, "in-group"), join(dir, "session")];
      const timer = join(dir, "timer.sh");
      writeFileSync(
        timer,
        `until { [ -s "${ingroup}" ] && [ -s "${session}" ]; } || ! kill -0 "$1" 2>/dev/null; do sleep 0.05; done\n`,
      );
      const hang = [
        // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
        `sleep 1000 & echo "$! $(date +%s)" > "${ingroup}"`,
        sessionChild(session, { record: true, unmark: true }).trim(),
        awaitReady(session).trim(),
        // Block on input, not elapsed time. Only the injected watchdog should end this run.
        `mkfifo "${join(dir, "blocked")}"`,
        `exec 8<>"${join(dir, "blocked")}"`,
        "read -r unused <&8",
        "",
      ].join("\n");
      const r = await gate({
        files: { ...UNIT_OK, "test/integration/stuck.test.ts": hang },
        budgets: { "stuck.test.ts": QUICK_S },
        config: withGate([{ unit_s: 1, integration_s: 1, total_s: 2, ceiling_s: 4 }]),
        env: {
          DEVD_TEST_RUN_CLOCK: "echo 1000",
          DEVD_TEST_RUN_PS: "true",
          DEVD_TEST_RUN_WATCHDOG_CMD: `bash ${timer}`,
        },
      });
      expect(r.timedOut).toBe(false);
      expect(r.out).toContain("ceiling: 4 s");
      expect(r.out).toContain("injected timer");
      expect(r.out).toContain("the gate passed its ceiling");
      const all = [...startedIn(ingroup), ...startedIn(session)];
      expect(all).toHaveLength(2);
      for (const child of all) expect(await stillRunning(child)).toBe(false);
      expect(r.code).toBe(1);
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "an invalid config exits 2 before any bun process, with the field path",
    async () => {
      // The other inputs run through the same parser in test/unit/scripts/gate-limits.test.ts.
      const bad: [unknown, string][] = [[[{ ...cls, unit_s: 30 }], "verify.gate[0].total_s"]];
      const runs = bad.map(([classes]) => gate({ files: UNIT_OK, config: withGate(classes) }));
      const results = await Promise.all(runs).finally(() => Promise.allSettled(runs));
      results.forEach((r, i) => {
        expect(r.code).toBe(2);
        expect(r.out).toContain(bad[i]?.[1] ?? "");
        expect(r.bunArgs).toEqual([]);
      });
    },
    TEST_MS,
  );

  /** A limits command that prints `lines`, taking the cores as its argument. */
  const printing = (lines: string) => {
    const file = join(caseDir(), "limits.sh");
    writeFileSync(file, `#!/bin/sh\ncat <<'EOF'\n${lines}\nEOF\n`);
    chmodSync(file, 0o755);
    return file;
  };

  test.concurrent(
    "limits that are valid alone but pass the total limit together exit 2 before any bun process",
    async () => {
      const cmd = printing(
        "UNIT_BUDGET_S=100\nINTEGRATION_BUDGET_S=100\nTOTAL_BUDGET_S=150\nCEILING_S=250",
      );
      const r = await gate({ files: UNIT_OK, env: { DEVD_TEST_RUN_LIMITS_CMD: cmd } });
      expect(r.code).toBe(2);
      expect(r.out).toContain("the unit and integration budgets pass the total limit");
      expect(r.bunArgs).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "the limits output is parsed, not evaluated",
    async () => {
      const pwned = join(caseDir(), "pwned");
      const cmd = printing(`UNIT_BUDGET_S=1; touch ${pwned}\nOTHER_S=5`);
      const r = await gate({ files: UNIT_OK, env: { DEVD_TEST_RUN_LIMITS_CMD: cmd } });
      expect(r.code).toBe(0);
      expect(existsSync(pwned)).toBe(false);
      expect(r.out).toContain("(budget 15 s)");
    },
    TEST_MS,
  );

  test.concurrent(
    "a limits command that exits 1 stops the gate with exit 2 before any bun process",
    async () => {
      const r = await gate({ files: UNIT_OK, env: { DEVD_TEST_RUN_LIMITS_CMD: "false" } });
      expect(r.code).toBe(2);
      expect(r.bunArgs).toEqual([]);
    },
    TEST_MS,
  );
});
