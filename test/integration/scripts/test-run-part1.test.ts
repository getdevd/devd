/**
 * scripts/test-run.sh, the test gate, on fake test trees (part 1 of 5; the helpers are in
 * test/helpers/test-run-fixture.ts). The cases run at once: each has its own root and its own
 * system temp dir, and every case proves the gate removes its run root when it ends.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { startedIn, stillRunning } from "../../helpers/proc.ts";
import { pollUntil } from "../../helpers/race.ts";
import {
  awaitReady,
  caseDir,
  fakeClock,
  gate,
  QUICK_S,
  TEST_MS,
  type Tree,
  UNIT_OK,
} from "../../helpers/test-run-fixture.ts";

describe("scripts/test-run.sh", () => {
  test("the total limit stays under the 600 s ceiling; time is the monotonic clock", () => {
    const script = readFileSync(join(REPO_ROOT, "scripts/test-run.sh"), "utf8");
    const value = (name: string) => Number(new RegExp(`^${name}=(\\d+)$`, "m").exec(script)?.[1]);
    expect(value("CEILING_S")).toBe(600);
    expect(value("TOTAL_BUDGET_S")).toBeLessThanOrEqual(value("CEILING_S"));
    expect(value("TOTAL_BUDGET_S")).toBeLessThanOrEqual(400);
    expect(value("UNIT_BUDGET_S")).toBe(15);
    expect(value("UNIT_BUDGET_S") + value("INTEGRATION_BUDGET_S")).toBeLessThanOrEqual(
      value("TOTAL_BUDGET_S"),
    );
    expect(value("INTEGRATION_BUDGET_S")).toBe(130);
    // The one clock source, unless a test injects one: CLOCK_MONOTONIC, never the wall.
    expect(script).toContain("clock_gettime(CLOCK_MONOTONIC)");
    expect(script).not.toMatch(/Time::HiRes=time\b/);
  });

  test("a machine with 4 cores or fewer gets the tier limits 18 and 156 and keeps the 400 s and 600 s limits", () => {
    const script = readFileSync(join(REPO_ROOT, "scripts/test-run.sh"), "utf8");
    const block = /^if \(\(cores <= 4\)\); then\n([\s\S]*?)^fi$/m.exec(script)?.[1] ?? "";
    const inClass = (name: string) =>
      Number(new RegExp(`^\\s+${name}=(\\d+)$`, "m").exec(block)?.[1]);
    expect(inClass("UNIT_BUDGET_S")).toBe(18);
    expect(inClass("INTEGRATION_BUDGET_S")).toBe(156);
    expect(inClass("TOTAL_BUDGET_S")).toBeNaN();
    expect(inClass("CEILING_S")).toBeNaN();
  });

  /**
   * A gate whose clock prints the `now` file (ms, 0 until written) and logs every value
   * it prints to `reads`. The one test file of `tier` drives the clock with `script`, built from
   * `setTo(ms)` (set the clock, then wait, bounded to 10 s, until the supervisor has
   * read that value while the file still runs; else the file fails). No real time
   * passes beyond the handshakes.
   */
  function gateWithClock(
    tier: "unit" | "integration" | "integration-only",
    script: (setTo: (ms: number, reads?: number) => string, dir: string) => string,
    env: Record<string, string> = {},
    config?: unknown,
    more: Pick<Tree, "budgets" | "constants" | "args"> = {},
  ) {
    const dir = caseDir();
    const defined = {
      ...(more.constants === undefined ? {} : { constants: more.constants }),
      ...(more.args === undefined ? {} : { args: more.args }),
    };
    const { path: clock, setTo } = fakeClock(dir);
    const body = script(setTo, dir);
    // The first file ends at 100 s, inside its own budget; the one under test then runs on.
    if (tier === "integration-only")
      return gate({
        files: { ...UNIT_OK, "test/integration/c.test.ts": body },
        budgets: { "c.test.ts": 130, ...more.budgets },
        ...defined,
        env: { DEVD_TEST_RUN_CLOCK: clock, ...env },
        config,
      });
    return gate(
      tier === "unit"
        ? {
            files: { "test/unit/a.test.ts": body },
            ...defined,
            env: { DEVD_TEST_RUN_CLOCK: clock, ...env },
            config,
          }
        : {
            config,
            files: {
              ...UNIT_OK,
              "test/integration/a.test.ts": setTo(100_000),
              "test/integration/c.test.ts": body,
            },
            budgets: { "a.test.ts": 130, "c.test.ts": 130, ...more.budgets },
            ...defined,
            env: { DEVD_TEST_RUN_CLOCK: clock, ...env },
          },
    );
  }
  const gateWithUnitClock = (script: Parameters<typeof gateWithClock>[1]) =>
    gateWithClock("unit", script);

  const gateConfig = (classes: unknown) => ({
    lint: ["true"],
    test: ["true"],
    test_report: "junit.xml",
    verify: { gate: classes },
  });
  const limitClass = { unit_s: 15, integration_s: 40, total_s: 60, ceiling_s: 70 };

  test.concurrent(
    "a config class sets the integration target: 50 s is over 40 s and not over 130 s",
    async () => {
      const r = await gateWithClock(
        "integration-only",
        (setTo) => setTo(50_000),
        {},
        gateConfig([limitClass]),
      );
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/over budget: integration-tier [\d.]+ s \(target 40 s\)/);
      expect(r.out).not.toContain("(target 130 s)");
    },
    TEST_MS,
  );

  test.concurrent(
    "a config class sets the ceiling: a file still active at 70 s is stopped there",
    async () => {
      const r = await gateWithClock(
        "integration-only",
        // hygiene-allow real-deadline: the child waits for the gate to kill it; a gate that does not kill it at 70 s lets it end after 3 s, so the assertions fail.
        (setTo) => `${setTo(69_900, 2)}${setTo(70_000)}sleep 3\n`,
        {},
        gateConfig([limitClass]),
      );
      expect(r.timedOut).toBe(false);
      expect(r.code).toBe(1);
      expect(r.out).toContain("was killed at its 70 s deadline");
    },
    TEST_MS,
  );

  /** The overrun file of a case, and its lines (name, seconds, budget) once the gate ended. */
  const overrunFile = () => join(caseDir(), "overruns");
  const overrunLines = (file: string) => {
    expect(existsSync(file)).toBe(true);
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => l.split("\t"));
  };

  test.concurrent(
    "a unit tier of 12 s passes under the 15 s budget",
    async () => {
      // The supervisor reads 12.5 s while the file still runs: only the budget lets it pass.
      const r = await gateWithUnitClock((setTo) => setTo(12_500));
      expect(r.code).toBe(0);
      const m = /unit tier: ([\d.]+) s \(budget 15 s\), exit 0/.exec(r.out);
      expect(m).not.toBeNull();
      const secs = Number(m?.[1]);
      expect(secs).toBeGreaterThanOrEqual(12);
      expect(secs).toBeLessThan(15);
    },
    TEST_MS,
  );

  test.concurrent(
    "a unit tier of 16 s passes, reports an overrun and writes it to the overrun file",
    async () => {
      const file = overrunFile();
      // The supervisor reads 16 s while the file still runs: past the 15 s target, far
      // under the ceiling's deadline.
      const r = await gateWithClock("unit", (setTo) => setTo(16_000), {
        DEVD_TEST_OVERRUN_FILE: file,
      });
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/over budget: unit-tier 1[67]\.\d s \(target 15 s\)/);
      expect(r.out).not.toContain("test-run FAILED");
      const lines = overrunLines(file);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.[0]).toBe("unit-tier");
      expect(Number(lines[0]?.[1])).toBeGreaterThanOrEqual(16);
      expect(lines[0]?.[2]).toBe("15");
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a unit tier that fails after 16 s still fails and still records its overrun",
    async () => {
      const file = overrunFile();
      const r = await gateWithClock("unit", (setTo) => `${setTo(16_000)}exit 1\n`, {
        DEVD_TEST_OVERRUN_FILE: file,
      });
      expect(r.code).toBe(1);
      expect(r.out).toContain("the unit tier failed (exit 1)");
      expect(r.out).toMatch(/over budget: unit-tier 1[67]\.\d s \(target 15 s\)/);
      expect(overrunLines(file).map(([name]) => name)).toEqual(["unit-tier"]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a unit tier the ceiling's deadline kills fails, naming that deadline",
    async () => {
      let alive = "";
      // The unit deadline is the time left to the 600 s ceiling. At 599.9 s the supervisor
      // reads the clock twice with the file alive; at 600 s it kills the file, which
      // would otherwise hang.
      const r = await gateWithUnitClock((setTo, dir) => {
        alive = join(dir, "alive-at-599.9");
        // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
        return `${setTo(599_900, 2)}touch "${alive}"\n${setTo(600_000)}sleep 1000\n`;
      });
      expect(existsSync(alive)).toBe(true);
      expect(r.timedOut).toBe(false);
      expect(r.code).toBe(1);
      expect(r.out).toContain("the unit tier passed its 600 s deadline");
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a unit tier that ends between 400 s and the ceiling passes and records unit-tier and total",
    async () => {
      const file = overrunFile();
      const r = await gateWithClock("unit", (setTo) => setTo(410_000), {
        DEVD_TEST_OVERRUN_FILE: file,
      });
      expect(r.code).toBe(0);
      expect(overrunLines(file).map(([name, , budget]) => [name, budget])).toEqual([
        ["unit-tier", "15"],
        ["total", "400"],
      ]);
      expect(r.out).toMatch(/over budget: total 4[01]\d\.\d s \(target 400 s\)/);
    },
    TEST_MS,
  );

  test.concurrent(
    "an integration file that ends between 400 s and the ceiling passes and records the tier and total",
    async () => {
      const file = overrunFile();
      // It starts at 100 s with 130 s of its own budget: only the time left to the ceiling
      // (500 s) limits it, and it ends at 410 s.
      const r = await gateWithClock("integration", (setTo) => setTo(410_000), {
        DEVD_TEST_OVERRUN_FILE: file,
      });
      expect(r.code).toBe(0);
      expect(r.out).toMatch(
        /test\/integration\/c\.test\.ts +3[01]\d\.\d s \(budget 130\.0 s\) over-budget/,
      );
      expect(overrunLines(file).map(([name, , budget]) => [name, budget])).toEqual([
        ["test/integration/c.test.ts", "130.0"],
        ["integration-tier", "130"],
        ["total", "400"],
      ]);
    },
    TEST_MS,
  );

  const CFILE = "test/integration/c.test.ts";

  test.concurrent(
    "an integration file that exits 0 past its budget is reported and passes",
    async () => {
      const file = overrunFile();
      // It starts at 100 s and ends at 160 s: 60 s, past its 10 s budget, before the ceiling.
      const r = await gateWithClock(
        "integration",
        (setTo) => setTo(160_000),
        { DEVD_TEST_OVERRUN_FILE: file },
        undefined,
        { budgets: { "c.test.ts": 10 } },
      );
      expect(r.code).toBe(0);
      expect(r.out).toContain(`over budget: ${CFILE} 60.0 s (target 10.0 s)`);
      expect(r.out).toMatch(/c\.test\.ts +60\.0 s \(budget 10\.0 s\) over-budget/);
      const entry = overrunLines(file).find(([name]) => name === CFILE);
      expect(entry?.[1]).toBe("60.0");
      expect(entry?.[2]).toBe("10.0");
    },
    TEST_MS,
  );

  test(
    "a hanging file is not killed at its budget, only at the ceiling",
    async () => {
      let alive = "";
      let marker = "";
      let go = "";
      // At 111 s the file is past its 10 s budget. It writes a marker and holds there until
      // the test has seen its process alive; then the clock goes to 600 s, where the
      // ceiling's deadline (500 s after the file's start) kills it.
      const running = gateWithClock(
        "integration",
        (setTo, dir) => {
          [alive, marker, go] = [join(dir, "pid"), join(dir, "at-111"), join(dir, "go")];
          // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
          return `echo "$$ $(date +%s)" > "${alive}"\n${setTo(111_000, 2)}touch "${marker}"\n${awaitReady(go)}${setTo(600_000)}sleep 1000\n`;
        },
        {},
        undefined,
        { budgets: { "c.test.ts": 10 } },
      );
      try {
        expect(await pollUntil(() => existsSync(marker), 10_000)).toBe(true);
        const [file] = startedIn(alive);
        if (file === undefined) throw new Error("the file wrote no pid");
        expect(await stillRunning(file)).toBe(true);
        writeFileSync(go, "go\n");
        const r = await running;
        expect(await stillRunning(file)).toBe(false);
        expect(r.timedOut).toBe(false);
        expect(r.code).toBe(1);
        expect(r.out).toContain(`${CFILE} was killed at its 500 s deadline`);
        expect(r.left).toEqual([]);
      } finally {
        // Release the file whatever happened, then wait for the gate to end.
        if (go !== "") writeFileSync(go, "go\n");
        await running.catch(() => undefined);
      }
    },
    TEST_MS,
  );

  test.concurrent(
    "a file that fails still fails, at once or after running past its budget, with no overrun",
    async () => {
      const [fast, slow] = [overrunFile(), join(caseDir(), "overruns-slow")];
      const failAtOnce = await gateWithClock(
        "integration",
        () => "exit 1\n",
        { DEVD_TEST_OVERRUN_FILE: fast },
        undefined,
        { budgets: { "c.test.ts": 10 } },
      );
      const failLate = await gateWithClock(
        "integration",
        (setTo) => `${setTo(160_000)}exit 1\n`,
        { DEVD_TEST_OVERRUN_FILE: slow },
        undefined,
        { budgets: { "c.test.ts": 10 } },
      );
      for (const { r, file } of [
        { r: failAtOnce, file: fast },
        { r: failLate, file: slow },
      ]) {
        expect(r.code).toBe(1);
        expect(r.out).toContain(`${CFILE} failed (exit 1)`);
        expect(r.out).toMatch(/c\.test\.ts +[\d.]+ s \(budget 10\.0 s\) failed/);
        expect(overrunLines(file).map(([name]) => name)).not.toContain(CFILE);
      }
    },
    TEST_MS,
  );

  test.concurrent(
    "a file past its budget and a gate past the ceiling still fails",
    async () => {
      // The clock stops at 3 s: past the file's 2 s budget, before its 4 s deadline, so
      // only the ceiling's real-time watchdog (4 s) ends the gate.
      const r = await gateWithClock(
        "integration-only",
        // hygiene-allow real-deadline: the child waits for the gate to end it.
        (setTo) => `${setTo(3_000)}sleep 1000\n`,
        {},
        undefined,
        {
          budgets: { "c.test.ts": 2 },
          constants: {
            UNIT_BUDGET_S: 1,
            INTEGRATION_BUDGET_S: 2,
            TOTAL_BUDGET_S: 3,
            CEILING_S: 4,
          },
        },
      );
      expect(r.timedOut).toBe(false);
      expect(r.code).toBe(1);
      expect(r.out).toContain("the gate passed its ceiling");
      expect(r.out).not.toContain("was killed at its");
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a run inside every target leaves the overrun file empty and prints no over budget line",
    async () => {
      const file = overrunFile();
      const loadFile = join(caseDir(), "load.tsv");
      const r = await gate({
        files: {
          ...UNIT_OK,
          "test/integration/x/one.test.ts": "exit 0\n",
          "test/integration/x/two.test.ts": "exit 0\n",
        },
        budgets: { "x/one.test.ts": QUICK_S, "x/two.test.ts": QUICK_S },
        git: true,
        env: { DEVD_TEST_OVERRUN_FILE: file, DEVD_TEST_LOAD_FILE: loadFile },
      });
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("over budget");
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("");
      // The load file names the integration files, slowest first, with their report seconds.
      const slowest = readFileSync(loadFile, "utf8")
        .split("\n")
        .filter((l) => l.startsWith("slowest\t"));
      expect(slowest).toHaveLength(1);
      const pairs = (slowest[0] ?? "").slice("slowest\t".length).split(",");
      expect(pairs).toHaveLength(2);
      const seconds = new Map<string, string>();
      for (const row of readFileSync(
        join(r.root, ".git", "devd-test-run", "integration.tsv"),
        "utf8",
      )
        .trim()
        .split("\n")) {
        const [f = "", sec = ""] = row.split("\t");
        seconds.set(f, sec);
      }
      const named: string[] = [];
      for (const pair of pairs) {
        const eq = pair.lastIndexOf("=");
        const f = pair.slice(0, eq);
        const sec = pair.slice(eq + 1);
        expect(sec).toMatch(/^[0-9]+\.[0-9]$/);
        expect(seconds.get(f)).toBe(sec);
        named.push(f);
      }
      expect(named.sort()).toEqual([
        "test/integration/x/one.test.ts",
        "test/integration/x/two.test.ts",
      ]);
      expect(Number(pairs[0]?.split("=")[1])).toBeGreaterThanOrEqual(
        Number(pairs[1]?.split("=")[1]),
      );
    },
    TEST_MS,
  );

  test.concurrent(
    "with the overrun file unset an overrun is reported and no file is written",
    async () => {
      const r = await gateWithClock("unit", (setTo) => setTo(16_000));
      expect(r.code).toBe(0);
      expect(r.out).toContain("over budget: unit-tier");
      expect(readdirSync(r.root).sort()).toEqual([
        "fake-bun",
        "lint",
        "node_modules",
        "scripts",
        "test",
      ]);
    },
    TEST_MS,
  );

  // Two files run at once on one clock. a.test.ts waits until c.test.ts has started, so the two
  // overlap; it then ends at 100 s and writes the marker. c.test.ts waits for the marker and then
  // for the gate to hold the result of a.test.ts, and only then sets the clock to 160 s, past the
  // 150 s overrun budget. Each wait ends on its event, so load cannot change the order; a wait
  // that never ends fails with a message naming the event.
  const sharedClock = (opts: { endDelayS?: number; seenAt?: number; polls?: number } = {}) => {
    const dir = caseDir();
    const { path: clock, setTo } = fakeClock(dir);
    const marker = join(dir, "a-done");
    const started = join(dir, "c-started");
    // hygiene-allow real-deadline: a bounded poll for an event; it ends on the event and never decides the result.
    const until = (cond: string, what: string, polls = 200) =>
      `i=0; while ! { ${cond}; } && [ $i -lt ${polls} ]; do sleep 0.05; i=$((i+1)); done\n{ ${cond}; } || { echo "timed out waiting for ${what}" >&2; exit 7; }\n`;
    const waitFile = (file: string, what: string) => until(`[ -e "${file}" ]`, what);
    const seen = `cat "$(dirname "$DEVD_TEST_RUN_PIDS")"/../slot-*/result 2>/dev/null | grep -q '^${opts.seenAt ?? 100_000} '`;
    // A pause after the marker delays the moment the gate reads the end of a.test.ts.
    const pause = opts.endDelayS === undefined ? "" : `sleep ${opts.endDelayS}\n`;
    const a = `${waitFile(started, "c.test.ts to start")}${setTo(100_000)}: > "${marker}"\n${pause}`;
    const c = `: > "${started}"\n${waitFile(marker, "a.test.ts to end")}${until(seen, "the gate to read the end of a.test.ts", opts.polls)}${setTo(160_000)}`;
    return gate({
      files: { ...UNIT_OK, "test/integration/a.test.ts": a, "test/integration/c.test.ts": c },
      budgets: { "a.test.ts": 130, "c.test.ts": 130 },
      env: { DEVD_TEST_RUN_CLOCK: clock, DEVD_TEST_RUN_FILE_JOBS: "2" },
    });
  };

  test.concurrent(
    "the gate reads the end of a.test.ts before c.test.ts moves the shared clock",
    async () => {
      const r = await sharedClock();
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/test\/integration\/a\.test\.ts +100\.0 s \(budget 130\.0 s\) pass/);
      expect(r.out).toMatch(/test\/integration\/c\.test\.ts +\S+ s \(budget 130\.0 s\)/);
      expect(r.out).not.toMatch(/over budget: test\/integration\/a\.test\.ts/);
    },
    TEST_MS,
  );

  test.concurrent(
    "the shared-clock order holds when the gate reads the end of a.test.ts 2 s late",
    async () => {
      const r = await sharedClock({ endDelayS: 2 });
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/test\/integration\/a\.test\.ts +100\.0 s \(budget 130\.0 s\) pass/);
      expect(r.out).not.toMatch(/over budget: test\/integration\/a\.test\.ts/);
    },
    TEST_MS,
  );

  test.concurrent(
    "a shared-clock wait for an event that never comes fails with a message naming the event",
    async () => {
      const r = await sharedClock({ seenAt: 1, polls: 20 });
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("timed out waiting for the gate to read the end of a.test.ts");
    },
    TEST_MS,
  );

  test.concurrent(
    "a late read of the end of a.test.ts in the wrapper makes the gate report an overrun",
    async () => {
      const ECHO = 'echo "$(($(now_ms) - started)) $code $late" >"$slot_dir/result.tmp"';
      const LOOP = "while (($(now_ms) < started + 150000)); do nap 0.02; done\n";
      const scenario = async (late: boolean) => {
        const dir = caseDir();
        const { path: clock, setTo } = fakeClock(dir);

        const marker = join(dir, "a-done");
        const started = join(dir, "c-started");
        const overruns = join(dir, "overruns");
        // hygiene-allow real-deadline: a bounded poll for a file; it ends on the file and never decides the result.
        const wait = (file: string) =>
          `i=0; while [ ! -e "${file}" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\n[ -e "${file}" ] || exit 7\n`;
        const a = `${wait(started)}${setTo(100_000)}: > "${marker}"\n`;
        // The control holds the clock until the gate has read the end of a.test.ts: the sibling
        // slot of this file holds the result "100000 ..." once the wrapper has read it.
        const seen = `cat "$(dirname "$DEVD_TEST_RUN_PIDS")"/../slot-*/result 2>/dev/null | grep -q '^100000 '`;
        // hygiene-allow real-deadline: a bounded poll for a file; it ends on the file and never decides the result.
        const slotRead = `i=0; while ! ${seen} && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\n${seen} || exit 7\n`;
        const c = `: > "${started}"\n${wait(marker)}${late ? "" : slotRead}${setTo(160_000)}`;
        // The edited wrapper of the binary build would wait past its 120 s deadline, so the edited
        // run follows an unedited one that fills the binary cache. The tree has no unit file: the
        // edited wrapper of the unit tier would wait past the gate's ceiling.
        let after = "";
        const r = await gate({
          files: {
            "test/unit/.keep": "",
            "test/integration/a.test.ts": a,
            "test/integration/c.test.ts": c,
          },
          budgets: { "a.test.ts": 130, "c.test.ts": 130 },
          // Three children at most (git, the warm run, the run): 3 * 15 s, under TEST_MS.
          // hygiene-allow real-deadline: the kill limit of a child process; it never decides the result.
          timeoutMs: 15_000,
          env: {
            DEVD_TEST_RUN_CLOCK: clock,
            DEVD_TEST_RUN_FILE_JOBS: "2",
            DEVD_TEST_OVERRUN_FILE: overruns,
          },
          git: true,
          ...(late
            ? {
                warm: {
                  reset: () => {
                    for (const f of ["now", "reads", "a-done", "c-started"])
                      rmSync(join(dir, f), { force: true });
                  },
                },
                scriptEdit: (script: string) => {
                  expect(script.split(ECHO).length).toBe(2);
                  after = script.replace(ECHO, () => `${LOOP}${ECHO}`);
                  return after;
                },
              }
            : {}),
        });
        return {
          r,
          after,
          overrunText: existsSync(overruns) ? readFileSync(overruns, "utf8") : "",
        };
      };
      const [control, edited] = await Promise.all([scenario(false), scenario(true)]);
      expect({ code: control.r.code, out: control.r.out }).toMatchObject({ code: 0 });
      expect(control.r.out).toMatch(/test\/integration\/a\.test\.ts +100\.0 s \(budget 130\.0 s\)/);
      expect(control.r.out).not.toContain("over budget: test/integration/a.test.ts");
      expect(control.overrunText).not.toContain("a.test.ts");
      // The edit adds the loop and nothing else.
      const real = readFileSync(join(REPO_ROOT, "scripts/test-run.sh"), "utf8");
      expect(edited.after.replace(LOOP, "")).toBe(real);
      expect(edited.r.out).toContain("a.test.ts 160.0 s (target 130.0 s)");
      expect(edited.overrunText).toContain("a.test.ts");
    },
    TEST_MS,
  );
});
