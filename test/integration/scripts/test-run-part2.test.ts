/**
 * scripts/test-run.sh, the test gate, on fake test trees (part 2 of 5; the helpers are in
 * test/helpers/test-run-fixture.ts). The cases run at once: each has its own root and its own
 * system temp dir, and every case proves the gate removes its run root when it ends.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { wallSeconds } from "../../helpers/env.ts";
import { killedGate, lockEnv } from "../../helpers/killed-gate.ts";
import { startedIn, stillRunning } from "../../helpers/proc.ts";
import { pollUntil } from "../../helpers/race.ts";
import {
  awaitReady,
  caseDir,
  failures,
  fakeClock,
  gate,
  linuxOnly,
  loadCounter,
  QUICK_S,
  sessionChild,
  TEST_MS,
  UNIT_OK,
} from "../../helpers/test-run-fixture.ts";

describe("scripts/test-run.sh", () => {
  test.concurrent(
    "budgets whose sum passes the total limit stop the gate at startup",
    async () => {
      const r = await gate({ files: UNIT_OK, constants: { UNIT_BUDGET_S: 280 } });
      expect(r.code).toBe(2);
      expect(r.out).toContain("the unit and integration budgets pass the total limit");
    },
    TEST_MS,
  );

  test.concurrent(
    "a clean run passes: the unit tier once with the guard, then each integration file alone",
    async () => {
      const r = await gate({
        files: { ...UNIT_OK, "test/integration/x/one.test.ts": "exit 0\n" },
        budgets: { "x/one.test.ts": QUICK_S },
      });
      expect(r.out).toContain("test-run passed");
      expect(r.code).toBe(0);
      expect(r.bunArgs).toEqual([
        expect.stringMatching(
          /^test --preload \.\/test\/unit\/guard\.ts --timeout 10000 .* test\/unit\/a\.test\.ts$/,
        ),
        "test --timeout 60000 test/integration/x/one.test.ts",
      ]);
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "every test-file suffix runs, in both tiers and from a directory operand",
    async () => {
      const marks = join(caseDir(), "marks");
      mkdirSync(marks);
      const suffixes = ["a.test.ts", "b_test.ts", "c.spec.ts", "d_spec.ts"];
      const files: Record<string, string> = { "test/unit/notes.ts": "exit 1\n" };
      const budgets: Record<string, number> = {};
      for (const name of suffixes) {
        files[`test/unit/${name}`] = `touch "${marks}/unit-${name}"\n`;
        files[`test/integration/${name}`] = `touch "${marks}/integration-${name}"\n`;
        budgets[name] = QUICK_S;
      }
      const full = await gate({ files, budgets });
      expect(full.code).toBe(0);
      const expected = suffixes.flatMap((n) => [`integration-${n}`, `unit-${n}`]).sort();
      expect(readdirSync(marks).sort()).toEqual(expected);
      // A directory operand lists the same files (a helper that is not a test is skipped).
      const dir = await gate({ files, budgets, args: ["test/unit"] });
      expect(dir.code).toBe(0);
      expect(dir.bunArgs).toHaveLength(1);
      for (const name of suffixes) expect(dir.bunArgs[0]).toContain(`test/unit/${name}`);
      expect(dir.bunArgs[0]).not.toContain("notes.ts");
    },
    TEST_MS,
  );

  test.concurrent(
    "the real bun runs a test of every suffix the gate lists",
    async () => {
      const marks = join(caseDir(), "marks");
      mkdirSync(marks);
      const suffixes = ["a.test.ts", "b_test.ts", "c.spec.ts", "d_spec.ts"];
      const files: Record<string, string> = {};
      for (const name of suffixes) {
        files[`test/integration/${name}`] =
          `import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("runs", () => writeFileSync(${JSON.stringify(join(marks, name))}, ""));\n`;
      }
      const budgets = Object.fromEntries(suffixes.map((n) => [n, QUICK_S]));
      const r = await gate({ files, budgets, realBun: true, args: ["test/integration"] });
      expect(r.code).toBe(0);
      expect(readdirSync(marks).sort()).toEqual([...suffixes].sort());
    },
    TEST_MS,
  );

  test.concurrent(
    "a failing file fails the gate",
    async () => {
      const r = await gate({
        files: { ...UNIT_OK, "test/integration/bad.test.ts": "exit 1\n" },
        budgets: { "bad.test.ts": QUICK_S },
      });
      expect(r.out).toContain("test/integration/bad.test.ts failed (exit 1)");
      expect(r.code).toBe(1);
    },
    TEST_MS,
  );

  test.concurrent(
    "a run that never ends is killed at the ceiling's deadline and the gate exits 1 within its margin",
    async () => {
      const r = await gate({
        // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
        files: { ...UNIT_OK, "test/integration/hang.test.ts": "sleep 1000\n" },
        budgets: { "hang.test.ts": QUICK_S },
        constants: { TOTAL_BUDGET_S: 1, CEILING_S: 3 },
      });
      expect(r.timedOut).toBe(false);
      // The file's deadline is the time left to the ceiling, and the ceiling's own
      // watchdog falls due then too: either ends the file, and both fail the gate.
      expect(r.out).toMatch(
        /test\/integration\/hang\.test\.ts was killed at its \d s deadline|the gate passed its ceiling/,
      );
      expect(r.code).toBe(1);
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a named file over its budget is killed: the time counts its setup, and overlapping cases count once",
    async () => {
      const r = await gate({
        files: {
          ...UNIT_OK,
          // Setup that outlasts the budget, before any test: the whole file is timed.
          // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
          "test/integration/setup.test.ts": "sleep 1000\nexit 0\n",
          // Thirty cases of a second each, all at once: 30 s summed, about 1 s of wall
          // time, under a 10 s budget either way round by a wide margin.
          "test/integration/overlap.test.ts":
            // hygiene-allow real-deadline: thirty overlapping one-second sleeps: the case checks that the budget counts wall time.
            "i=0; while [ $i -lt 30 ]; do sleep 1 & i=$((i+1)); done\nwait\n",
        },
        budgets: { "setup.test.ts": 2, "overlap.test.ts": QUICK_S },
        // Named files have no ceiling: the budget is the kill limit.
        args: ["test/integration/setup.test.ts", "test/integration/overlap.test.ts"],
      });
      expect(r.out).toContain("test/integration/setup.test.ts was killed at its 2 s deadline");
      expect(r.out).toMatch(
        /test\/integration\/overlap\.test\.ts +[\d.]+ s \(budget 10\.0 s\) pass/,
      );
      expect(r.code).toBe(1);
    },
    TEST_MS,
  );

  test.concurrent(
    "an injected stepping clock decides every elapsed time: an instant file is over its budget",
    async () => {
      // Each read of the clock moves it 20 s: the file ends at once in real time, but
      // the gate's clock says it took at least 20 s, over its 10 s budget.
      const ticks = join(caseDir(), "ticks");
      const clock = join(caseDir(), "clock.sh");
      writeFileSync(
        clock,
        `#!/bin/sh\nn=$(cat "${ticks}" 2>/dev/null || echo 0)\nn=$((n + 20000))\necho $n > "${ticks}"\necho $n\n`,
      );
      chmodSync(clock, 0o755);
      const r = await gate({
        files: { ...UNIT_OK, "test/integration/instant.test.ts": "exit 0\n" },
        budgets: { "instant.test.ts": QUICK_S },
        args: ["test/integration/instant.test.ts"],
        env: { DEVD_TEST_RUN_CLOCK: clock },
      });
      expect(r.out).toMatch(
        /test\/integration\/instant\.test\.ts (took [\d.]+ s, over its 10\.0 s budget|was killed at its 10 s deadline)/,
      );
      expect(r.code).toBe(1);
    },
    TEST_MS,
  );

  test.concurrent(
    "a surviving child in the file's own process group is found and killed, without reading any environment",
    async () => {
      // DEVD_TEST_RUN_PS lists nothing: the marker cannot be read, as on a host that
      // hides other processes' environments. The process group still finds it.
      const ready = join(caseDir(), "ready");
      const r = await gate({
        files: {
          ...UNIT_OK,
          // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
          "test/integration/orphan.test.ts": `(sleep 1000 & echo "$! $(date +%s)" > "${ready}")\n${awaitReady(ready)}exit 0\n`,
        },
        budgets: { "orphan.test.ts": QUICK_S },
        env: { DEVD_TEST_RUN_PS: "true" },
      });
      const [child] = startedIn(ready);
      if (child === undefined) throw new Error("the fixture wrote no child");
      expect(r.out).toContain(`survivor after test/integration/orphan.test.ts: pid ${child.pid}`);
      expect(await stillRunning(child)).toBe(false);
      expect(r.out).toContain("test/integration/orphan.test.ts left 1 process(es) running");
      expect(r.code).toBe(1);
    },
    TEST_MS,
  );

  test.concurrent(
    "a child in a session of its own, not recorded, is found by the run marker",
    async () => {
      // The child leaves the file's session and is not recorded: only its marker is
      // left. DEVD_TEST_RUN_PS is the listing the child writes itself, with its marker.
      const ready = join(caseDir(), "listing");
      const r = await gate({
        files: {
          ...UNIT_OK,
          "test/integration/marked.test.ts": `${sessionChild(ready, { record: false, unmark: false })}${awaitReady(ready)}exit 0\n`,
        },
        budgets: { "marked.test.ts": QUICK_S },
        env: { DEVD_TEST_RUN_PS: `cat ${ready}` },
      });
      const [child] = startedIn(ready);
      if (child === undefined) throw new Error("the fixture wrote no child");
      expect(r.out).toContain(`survivor after test/integration/marked.test.ts: pid ${child.pid}`);
      expect(await stillRunning(child)).toBe(false);
      expect(r.code).toBe(1);
    },
    TEST_MS,
  );

  test.concurrent(
    "a grandchild that dropped the marker is found by its recorded process group",
    async () => {
      // Its own session, recorded the way the spawn helper records a child, and no
      // DEVD_TEST_RUN in its environment.
      const ready = join(caseDir(), "ready");
      const r = await gate({
        files: {
          ...UNIT_OK,
          "test/integration/group.test.ts": `${sessionChild(ready, { record: true, unmark: true })}${awaitReady(ready)}exit 0\n`,
        },
        budgets: { "group.test.ts": QUICK_S },
      });
      const [child] = startedIn(ready);
      if (child === undefined) throw new Error("the fixture wrote no child");
      expect(r.out).toContain(`survivor after test/integration/group.test.ts: pid ${child.pid}`);
      expect(await stillRunning(child)).toBe(false);
      expect(r.code).toBe(1);
    },
    TEST_MS,
  );

  test.concurrent(
    "a recorded group whose pid now belongs to another process is left alone",
    async () => {
      // The record names a live process that is not the run's (this test's own bun),
      // as if the pid had been reused: its start time does not match, so it is spared.
      const stranger = process.pid;
      const r = await gate({
        files: {
          ...UNIT_OK,
          "test/integration/stale.test.ts": `echo "${stranger} 1000000000" >> "$DEVD_TEST_RUN_PIDS"\nexit 0\n`,
        },
        budgets: { "stale.test.ts": QUICK_S },
      });
      expect(r.out).not.toContain(`pid ${stranger}`);
      expect(r.code).toBe(0);
    },
    TEST_MS,
  );

  test.concurrent(
    "--measure runs each file N times and writes raw times, the p95 and twice it as the budget",
    async () => {
      const r = await gate({
        files: { ...UNIT_OK, "test/integration/timed.test.ts": "sleep 0.3\n" },
        budgets: { "timed.test.ts": 5 },
        args: ["--measure=2", "test/integration/timed.test.ts"],
        git: true,
      });
      expect(r.code).toBe(0);
      expect(r.bunArgs).toEqual([
        "test --timeout 60000 test/integration/timed.test.ts",
        "test --timeout 60000 test/integration/timed.test.ts",
      ]);
      const rows = readFileSync(join(r.root, ".git/devd-test-run/measure.tsv"), "utf8")
        .trim()
        .split("\n")
        .map((l) => l.split("\t"));
      expect(rows[0]).toEqual(["file", "runs_ms", "p95_ms", "budget_s"]);
      const [file, runsMs, p95Ms, budgetS] = rows[1] ?? [];
      expect(file).toBe("test/integration/timed.test.ts");
      const samples = (runsMs ?? "").split(" ").map(Number);
      expect(samples).toHaveLength(2);
      // p95 of two samples is the larger; the budget is twice it, rounded up to 0.5 s.
      expect(Number(p95Ms)).toBe(Math.max(...samples));
      const budgetMs = Number(budgetS) * 1000;
      expect(budgetMs).toBeGreaterThanOrEqual(2 * Number(p95Ms));
      expect(budgetMs - 2 * Number(p95Ms)).toBeLessThan(500);
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a file killed mid-run leaves no process and no run-root entry",
    async () => {
      // Mid-run: a temp dir made, a child in its group, a recorded child in a session
      // of its own (each written down once in place), then a hang. A named file has no ceiling, so its budget kills it.
      const dir = caseDir();
      const [ingroup, session] = [join(dir, "in-group"), join(dir, "session")];
      const hang = [
        'mkdir "$TMPDIR/half-made"',
        // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
        `sleep 1000 & echo "$! $(date +%s)" > "${ingroup}"`,
        sessionChild(session, { record: true, unmark: false }).trim(),
        awaitReady(session).trim(),
        // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
        "sleep 1000",
        "",
      ].join("\n");
      const r = await gate({
        files: { ...UNIT_OK, "test/integration/killed.test.ts": hang },
        budgets: { "killed.test.ts": 3 },
        args: ["test/integration/killed.test.ts"],
        env: { DEVD_TEST_RUN_PS: "true" },
      });
      const all = [...startedIn(ingroup), ...startedIn(session)];
      expect(all).toHaveLength(2);
      for (const child of all) expect(await stillRunning(child)).toBe(false);
      expect(r.out).toContain("removed 1 entries the killed test/integration/killed.test.ts left");
      // The kill is the one failure: no survivor or run-root failure on top of it.
      expect(failures(r.out)).toEqual([
        "  test/integration/killed.test.ts was killed at its 3 s deadline",
      ]);
      expect(r.code).toBe(1);
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "at the ceiling the gate ends the running file and sweeps what it left",
    async () => {
      // A clock that never moves: no deadline ever falls due. The ceiling's real-time
      // watchdog is set far out. The clock command reaches the ceiling itself, by sending
      // the gate the signal the watchdog sends (and stopping the watchdog), once both children have written their
      // lines: the ceiling falls after the children start, whatever the host speed.
      const dir = caseDir();
      const [ingroup, session] = [join(dir, "in-group"), join(dir, "session")];
      const gatePidFile = join(dir, "gate-pid");
      const clock = join(dir, "ceiling-clock.sh");
      writeFileSync(
        clock,
        `#!/bin/sh\nif [ -s "${ingroup}" ] && [ -s "${session}" ] && [ -s "${gatePidFile}" ] && [ ! -e "${dir}/sent" ]; then : > "${dir}/sent"; g=$(cat "${gatePidFile}"); pkill -P "$g" -f "^perl -e sleep"; kill -TERM "$g"; fi\necho 1000\n`,
      );
      chmodSync(clock, 0o755);
      const hang = [
        // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
        `sleep 1000 & echo "$! $(date +%s)" > "${ingroup}"`,
        sessionChild(session, { record: true, unmark: true }).trim(),
        awaitReady(session).trim(),
        // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
        "sleep 1000",
        "",
      ].join("\n");
      const r = await gate({
        files: { ...UNIT_OK, "test/integration/stuck.test.ts": hang },
        budgets: { "stuck.test.ts": QUICK_S },
        constants: { TOTAL_BUDGET_S: 2, CEILING_S: 120 },
        env: { DEVD_TEST_RUN_CLOCK: clock, DEVD_TEST_RUN_PS: "true" },
        started: (pid) => writeFileSync(gatePidFile, `${pid}\n`),
      });
      expect(r.timedOut).toBe(false);
      expect(r.out).toContain("the gate passed its ceiling");
      const all = [
        ...startedIn(ingroup, { exited: () => true }),
        ...startedIn(session, { exited: () => true }),
      ];
      expect(all).toHaveLength(2);
      for (const child of all) expect(await stillRunning(child)).toBe(false);
      expect(r.code).toBe(1);
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "an interrupt stops the ceiling's watchdog and ends the running file",
    async () => {
      const dir = caseDir();
      const ready = join(dir, "ready");
      let gatePid = 0;
      let startedS = 0;
      const pending = gate({
        files: {
          ...UNIT_OK,
          // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
          "test/integration/long.test.ts": `sleep 1000 & echo "$! $(date +%s)" > "${ready}"\nsleep 1000\n`,
        },
        budgets: { "long.test.ts": QUICK_S },
        started: (pid) => {
          gatePid = pid;
          startedS = wallSeconds();
        },
      });
      // Once the file has started its child, interrupt the gate.
      await pollUntil(() => existsSync(ready), 20_000);
      expect(existsSync(ready)).toBe(true);
      process.kill(gatePid, "SIGINT");
      const r = await pending;
      expect(r.code).toBe(130);
      const watchdog = Number(/watchdog pid (\d+)/.exec(r.out)?.[1]);
      expect(watchdog).toBeGreaterThan(0);
      expect(await stillRunning({ pid: watchdog, startedS })).toBe(false);
      for (const child of startedIn(ready)) expect(await stillRunning(child)).toBe(false);
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a directory left in the run root fails the gate and is removed",
    async () => {
      const r = await gate({
        files: { ...UNIT_OK, "test/integration/litter.test.ts": 'mkdir "$TMPDIR/left-behind"\n' },
        budgets: { "litter.test.ts": QUICK_S },
      });
      expect(r.out).toContain("left in the run root: left-behind");
      expect(r.code).toBe(1);
      expect(r.left).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a loaded host is inconclusive: exit 3 before any test runs",
    async () => {
      const r = await gate({
        files: UNIT_OK,
        env: { DEVD_TEST_RUN_LOAD: "20", DEVD_TEST_RUN_CORES: "2" },
      });
      expect(r.out).toContain("inconclusive");
      expect(r.code).toBe(3);
      expect(r.bunArgs).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "an idle host is admitted whatever the real load: the injected reading of 0 runs the tests",
    async () => {
      const r = await gate({
        files: UNIT_OK,
        env: { DEVD_TEST_RUN_LOAD: "0", DEVD_TEST_RUN_CORES: "2" },
      });
      expect(r.out).not.toContain("inconclusive");
      expect(r.out).toContain("host: load 0 on 2 cores");
      expect(r.code).toBe(0);
      expect(r.bunArgs.length).toBeGreaterThan(0);
    },
    TEST_MS,
  );

  test.concurrent(
    "admission limit: load 4 on 4 cores is admitted, load 4.1 is not",
    async () => {
      const at = await gate({
        files: UNIT_OK,
        env: { DEVD_TEST_RUN_LOAD: "4", DEVD_TEST_RUN_CORES: "4" },
      });
      const over = await gate({
        files: UNIT_OK,
        env: {
          DEVD_TEST_RUN_LOAD: "4.1",
          DEVD_TEST_RUN_CORES: "4",
          DEVD_TEST_RUN_ADMIT_WAIT: "0",
        },
      });
      expect(at.code).toBe(0);
      expect(over.out).toContain("host loaded: load 4.1 on 4 cores (try 2 of 2)");
      expect(over.code).toBe(3);
    },
    TEST_MS,
  );

  test.concurrent(
    "a test file outside the two tiers fails the full gate",
    async () => {
      const r = await gate({ files: { ...UNIT_OK, "test/stray/z_spec.ts": "exit 0\n" } });
      expect(r.out).toContain(
        "test/stray/z_spec.ts: a test file outside test/unit/ and test/integration/",
      );
      expect(r.code).toBe(1);
      expect(r.bunArgs).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "selected files go to their own tier only; --rerun-each multiplies the budget and is passed on",
    async () => {
      const r = await gate({
        files: { ...UNIT_OK, "test/integration/once.test.ts": "exit 0\n" },
        budgets: { "once.test.ts": 3 },
        args: ["--", "--rerun-each=2", "--randomize", "test/integration/once.test.ts"],
      });
      expect(r.bunArgs).toEqual([
        "test --timeout 60000 --rerun-each=2 --randomize test/integration/once.test.ts",
      ]);
      expect(r.out).toMatch(/once\.test\.ts +[\d.]+ s \(budget 6\.0 s\) pass/);
      expect(r.code).toBe(0);
    },
    TEST_MS,
  );
});

describe("scripts/test-run.sh: inconclusive on a busy host", () => {
  test.concurrent(
    "a killed file: 6 on 8 cores is inconclusive; 1, exactly half and no reading stay a failure",
    async () => {
      const runs = ["echo 6", "echo 1", "echo 4", "true"].map((cmd) =>
        killedGate({ DEVD_TEST_RUN_LOAD_CMD: cmd }),
      );
      const [busy, ...rest] = await Promise.all(runs).finally(() => Promise.allSettled(runs));
      if (busy === undefined) throw new Error("no result");
      expect(busy.out).toContain("inconclusive: machine busy (load 6 on 8 cores)");
      expect(busy.code).toBe(3);
      for (const r of rest) {
        expect(r.out).not.toContain("inconclusive");
        expect(r.code).toBe(1);
      }
    },
    TEST_MS,
  );

  test.concurrent(
    "the end reading counts: 1 at the start and 6 at the end is inconclusive, with a failed test it is a failure",
    async () => {
      // The two gates are independent, each with its own counter: they run at once.
      const counter = join(caseDir(), "n");
      const counter2 = join(caseDir(), "n");
      const ended = killedGate({ DEVD_TEST_RUN_LOAD_CMD: loadCounter(counter, "1", "6") });
      // One file at a time: the failing file ends before the hanging one moves the clock.
      const failed = killedGate(
        { DEVD_TEST_RUN_LOAD_CMD: loadCounter(counter2, "1", "6"), DEVD_TEST_RUN_FILE_JOBS: "1" },
        { "test/integration/a-bad.test.ts": "exit 1\n" },
      );
      const [r, bad] = await Promise.all([ended, failed]).finally(() =>
        Promise.allSettled([ended, failed]),
      );
      expect(r.out).toContain("inconclusive: machine busy (load 6 on 8 cores)");
      expect(r.code).toBe(3);
      expect(bad.code).toBe(1);
    },
    TEST_MS,
  );

  // A gate with one file that sets the clock: an integration file starts at 100 s, after a first
  // file; a unit file starts at 0. No real time passes beyond the handshakes.
  const clockedGate = (
    tier: "unit" | "integration",
    body: (setTo: (ms: number) => string) => string,
  ) => {
    const { path: clock, setTo } = fakeClock(caseDir());
    const env = { ...lockEnv(), DEVD_TEST_RUN_LOAD: "6", DEVD_TEST_RUN_CLOCK: clock };
    if (tier === "unit") return gate({ files: { "test/unit/a.test.ts": body(setTo) }, env });
    return gate({
      files: {
        ...UNIT_OK,
        "test/integration/a.test.ts": setTo(100_000),
        "test/integration/c.test.ts": body(setTo),
      },
      budgets: { "a.test.ts": 130, "c.test.ts": 130 },
      env,
    });
  };

  linuxOnly(
    "a tier overrun and a gate overrun, with no killed file, pass on a busy host and are reported",
    async () => {
      // The clock ends the integration tier at 135 s (budget 130 s) and the total at 410 s (target 400 s, ceiling 600 s).
      const tierRun = clockedGate("integration", (setTo) => setTo(135_000));
      const overRun = clockedGate("unit", (setTo) => setTo(410_000));
      const [tier, over] = await Promise.all([tierRun, overRun]).finally(() =>
        Promise.allSettled([tierRun, overRun]),
      );
      for (const r of [tier, over]) {
        expect(r.out).not.toContain("was killed");
        expect(r.out).not.toContain("inconclusive");
        expect(r.code).toBe(0);
      }
      expect(tier.out).toContain("over budget: integration-tier");
      expect(over.out).toContain("over budget: total");
    },
    TEST_MS,
  );

  linuxOnly(
    "a failed test keeps exit 1 on a busy host, with a tier overrun and with a gate overrun",
    async () => {
      const tierRun = clockedGate("integration", (setTo) => `${setTo(135_000)}exit 1\n`);
      const overRun = clockedGate("unit", (setTo) => `${setTo(410_000)}exit 1\n`);
      const [tier, over] = await Promise.all([tierRun, overRun]).finally(() =>
        Promise.allSettled([tierRun, overRun]),
      );
      expect(tier.out).toContain("over budget: integration-tier");
      expect(tier.code).toBe(1);
      expect(over.out).toContain("over budget: total");
      expect(over.code).toBe(1);
    },
    TEST_MS,
  );

  test.concurrent(
    "a busy host with every file passing still exits 0",
    async () => {
      const r = await gate({ files: UNIT_OK, env: { ...lockEnv(), DEVD_TEST_RUN_LOAD: "6" } });
      expect(r.code).toBe(0);
    },
    TEST_MS,
  );
});
