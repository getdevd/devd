/**
 * The test helpers that start real programs must enforce their timeout on the real
 * clock: a hung child has to fail the test fast, not hang it to the runner's limit.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { readJunit } from "../../../src/verify/junit.ts";
import * as budgetMod from "../../helpers/budget.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import {
  awaitOwnedGone,
  killGroupQuietly,
  killOwnedGroup,
  ownedMembers,
  pollGroup,
  startedIn,
  stillRunning,
} from "../../helpers/proc.ts";
import * as race from "../../helpers/race.ts";
import { ShipRepo } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Every real child here: the controlled environment, with a HOME that does not exist. */
const CHILD_ENV = childEnv("/nonexistent/devd-test-home");

const FIXTURES = join(REPO_ROOT, "test", "fixtures", "isolation");

/** The fixture child's own deadline: well inside each test's 60 s budget, which leaves room for setup, parsing and cleanup. */
const FIXTURE_RUN_MS = 30_000;

/**
 * Runs `bun test` on fixture files in a fresh process, from the repo root, with the
 * JUnit reporter: each test's outcome is read from the report, not from the console.
 */
async function bunTest(files: readonly string[]) {
  const report = join(tempDir(), "junit.xml");
  const res = await exec({
    cmd: process.execPath,
    args: [
      "test",
      "--reporter=junit",
      "--reporter-outfile",
      report,
      ...files.map((f) => join(FIXTURES, f)),
    ],
    purpose: "test: run fixture test files",
    timeoutMs: FIXTURE_RUN_MS,
    cwd: REPO_ROOT,
    env: childEnv(tempDir()),
  });
  const junit = readJunit(existsSync(report) ? readFileSync(report, "utf8") : "");
  if (!junit.ok) throw new Error(`the fixture run wrote no readable report: ${junit.error}`);
  return { ...res, outcomes: [...junit.value.tests.entries()] };
}

describe("test helpers that run real programs", () => {
  test("exec kills a hung child at its timeout", async () => {
    const res = await exec({
      cmd: "sh",
      // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
      args: ["-c", "sleep 1000"],
      purpose: "test: a hung child",
      timeoutMs: 200,
      env: CHILD_ENV,
    });
    expect({ timedOut: res.timedOut, exitCode: res.exitCode }).toEqual({
      timedOut: true,
      exitCode: null,
    });
  }, 30_000);

  test("under a supervised fake clock that never moves, a hung child is still killed and reaped", async () => {
    const clock = new SupervisedClock(1_000);
    let pgid = 0;
    const res = await run(
      {
        cmd: "sh",
        // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
        args: ["-c", "sleep 1000 & sleep 1000"],
        purpose: "test: hung",
        timeoutMs: 200,
        env: CHILD_ENV,
      },
      { clock, logger: new MemoryLogger(clock), onSpawn: (pid) => (pgid = pid) },
    );
    try {
      expect(res.ok && { timedOut: res.value.timedOut, exitCode: res.value.exitCode }).toEqual({
        timedOut: true,
        exitCode: null,
      });
      // The fake time did not move: only the real deadline can have ended the child.
      expect(clock.now()).toBe(1_000);
      expect(clock.pendingTimers()).toBe(0);
      expect(await pollGroup(pgid, (m) => m.length === 0)).toEqual([]);
    } finally {
      killGroupQuietly(pgid);
    }
  }, 30_000);
});

describe("ShipRepo.remoteRef", () => {
  test("a missing ref reads as absent; a failed look throws instead", async () => {
    const r = await ShipRepo.create();
    expect(await r.remoteRef("refs/heads/main")).toMatch(/^[0-9a-f]{40}$/);
    expect(await r.remoteRef("refs/heads/devd/none")).toBe("");
    // Not a repository any more: git exits 128, which is not "the ref is absent".
    rmSync(join(r.remote, "HEAD"));
    await expect(r.remoteRef("refs/heads/devd/none")).rejects.toThrow("git rev-parse");
  }, 60_000);
});

describe("test isolation across files", () => {
  test("every file's temp dirs are removed, not only the first file's", async () => {
    const res = await bunTest(["first.fixture.ts", "second.fixture.ts"]);
    expect(res.exitCode).toBe(0);
    const dirs = [...`${res.stdout}${res.stderr}`.matchAll(/^TEMPDIR (.+)$/gm)].map((m) => m[1]);
    expect(dirs).toHaveLength(2);
    expect(dirs.filter((d) => d !== undefined && existsSync(d))).toEqual([]);
  }, 60_000);

  test("a file that leaves process.env or the cwd changed fails the run and is named", async () => {
    const res = await bunTest(["leaks-env.fixture.ts"]);
    expect(res.exitCode).not.toBe(0);
    const out = `${res.stdout}${res.stderr}`;
    expect(out).toContain("DEVD_LEAKED_BY_A_TEST");
    expect(out).toContain("working directory");
    expect(res.outcomes).toEqual([
      [
        expect.stringContaining("a test that changes process.env and the cwd"),
        [expect.not.stringMatching(/^(passed|skipped)$/)],
      ],
    ]);
  }, 60_000);
});

describe("signalling only the process groups a test owns", () => {
  test("a group is killed only while it holds a process with the marker; once gone it is never signalled again", async () => {
    // A unique path as the marker, in the command line of the group's only process.
    const marker = tempDir("devd-owned-");
    const ready = join(tempDir(), "ready");
    let pgid = 0;
    // A fake clock never fires the kill limit: the test ends the child itself.
    const clock = new FakeClock();
    const ran = run(
      {
        // One process that never forks: a forked shell child would show the marker before its exec.
        cmd: "perl",
        args: [
          "-e",
          'open(F, ">", $ARGV[1]) or die; close F; select(undef, undef, undef, undef)',
          marker,
          ready,
        ],
        purpose: "test: a process group the test owns",
        // hygiene-allow real-deadline: a fake clock never fires this limit; the test ends the child itself.
        timeoutMs: 30_000,
        env: CHILD_ENV,
      },
      { clock, logger: new MemoryLogger(clock), onSpawn: (pid) => (pgid = pid) },
    );
    let ended = false;
    void ran.then(
      () => (ended = true),
      () => (ended = true),
    );
    try {
      // The child writes the file after its exec, so its marker is in the process list. The wait
      // ends on that event, or when the child ends without it.
      while (!existsSync(ready)) {
        if (ended) throw new Error("the child ended before it was ready");
        await ownedMembers(pgid, marker);
      }
      expect(await ownedMembers(pgid, marker)).toEqual([pgid]);
      expect(await killOwnedGroup(pgid, `${marker}-someone-else`)).toBe(false);
      expect(await ownedMembers(pgid, marker)).toEqual([pgid]);

      expect(await killOwnedGroup(pgid, marker)).toBe(true);
      const res = await ran;
      expect(res.ok && res.value.signal).toBe("SIGKILL");
      expect(await awaitOwnedGone(pgid, marker)).toEqual([]);
      expect(await killOwnedGroup(pgid, marker)).toBe(false);
    } finally {
      await killOwnedGroup(pgid, marker);
      await ran;
    }
  }, 60_000);
});

describe("stillRunning", () => {
  test("a killed child nobody has reaped is not running, and a live one is", async () => {
    const file = join(tempDir(), "started");
    // The parent is perl, not sh: dash reaps a child that dies before its exec (SIGCHLD handler).
    // Perl installs no handler and never waits, so the killed child stays a zombie.
    // hygiene-allow real-deadline: the children live until the test kills them.
    const script = `my $f = shift; my @k;
for (1, 2) { my $p = fork // die "fork: $!"; if (!$p) { exec "sleep", "1000"; exit 127 } push @k, $p }
open(my $h, ">", "$f.t") or die "open: $!"; print $h "$_ ", time, "\\n" for @k; close $h; rename "$f.t", $f or die "rename: $!";
kill "KILL", $k[0]; exec "sleep", "1000";`;
    const clock = new SupervisedClock();
    let shellPid = 0;
    const ran = run(
      {
        cmd: "perl",
        args: ["-e", script, file],
        purpose: "test: a parent that leaves an unreaped child",
        // hygiene-allow real-deadline: a kill limit for a child the test ends itself; it never fires.
        timeoutMs: 30_000,
        env: CHILD_ENV,
      },
      { clock, logger: new MemoryLogger(clock), onSpawn: (pid) => (shellPid = pid) },
    );
    try {
      // hygiene-allow real-deadline: the file is written at once; the bound matters on a failure only.
      expect(
        await race.pollUntilAsync(
          () => Promise.resolve(existsSync(file) && startedIn(file).length === 2),
          5000,
        ),
      ).toBe(true);
      const [dead, live] = startedIn(file);
      if (dead === undefined || live === undefined) throw new Error("the children never started");
      const isZombie = async () => {
        const res = await exec({
          cmd: "ps",
          args: ["-o", "stat=", "-p", String(dead.pid)],
          purpose: "test: state of the killed child",
          // hygiene-allow real-deadline: a kill limit for ps; withDeadline below bounds the whole wait.
          timeoutMs: 5000,
          env: CHILD_ENV,
        });
        return res.stdout.trim().startsWith("Z");
      };
      // hygiene-allow real-deadline: one bound on the whole wait, whatever each ps takes.
      const zombie = race.withDeadline("zombie wait", race.pollUntilAsync(isZombie, 5000), 6000);
      expect(await zombie).toBe(true);
      expect(await stillRunning(dead)).toBe(false);
      expect(await stillRunning(live)).toBe(true);
    } finally {
      // The shell leads its own group, so this also ends children whose pids were never written.
      if (shellPid > 0) killGroupQuietly(shellPid);
      await ran;
    }
  }, 60_000);

  test("a slow host between the ps sample and the clock read does not change the answer", async () => {
    const file = join(tempDir(), "started");
    // The child writes its own pid and start second, then becomes the sleeper.
    const script = `my $f = shift;
open(my $h, ">", "$f.t") or die "open: $!"; print $h "$$ ", time, "\\n"; close $h; rename "$f.t", $f or die "rename: $!";
exec "sleep", "1000";`;
    const clock = new SupervisedClock();
    let shellPid = 0;
    const ran = run(
      {
        cmd: "perl",
        args: ["-e", script, file],
        purpose: "test: a live child that records its own start",
        // hygiene-allow real-deadline: a kill limit for a child the test ends itself; it never fires.
        timeoutMs: 30_000,
        env: CHILD_ENV,
      },
      { clock, logger: new MemoryLogger(clock), onSpawn: (p) => (shellPid = p) },
    );
    // hygiene-allow real-deadline: the file is written at once; the bound matters on a failure only.
    expect(await race.pollUntilAsync(() => Promise.resolve(existsSync(file)), 5000)).toBe(true);
    const [child] = startedIn(file);
    if (child === undefined) throw new Error("the child never started");
    // Every clock read comes 3 s late, as on a loaded host.
    // hygiene-allow real-clock: stillRunning reads the real clock; the test makes that read late.
    const late = spyOn(Date, "now").mockImplementation(
      // hygiene-allow timing: the wall time in ms, read without the clock that is replaced.
      () => performance.timeOrigin + performance.now() + 3000,
    );
    try {
      expect(await stillRunning(child)).toBe(true);
      // A pid that the system gave to another process later is not the same process.
      expect(await stillRunning({ pid: child.pid, startedS: child.startedS - 60 })).toBe(false);
    } finally {
      late.mockRestore();
      killGroupQuietly(shellPid);
      await ran;
    }
  }, 60_000);
});

/** CPU time (user + system) in ms that `f` uses, with its real duration. */
async function cpuMs(f: () => Promise<void>): Promise<number> {
  const before = process.cpuUsage();
  await f();
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
}

describe("the parent side of a race does not spin", () => {
  test("waitForFile waits for a late file without using the CPU", async () => {
    const dir = tempDir();
    const file = join(dir, "late");
    const script = join(dir, "late.ts");
    await Bun.write(
      script,
      `import { writeFileSync } from "node:fs";
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
writeFileSync(${JSON.stringify(file)}, "");`,
    );
    let pid = 0;
    const child = run(
      {
        cmd: process.execPath,
        args: [script],
        purpose: "test: late file",
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
        timeoutMs: 10_000,
        env: CHILD_ENV,
      },
      {
        clock: race.observedClock(() => {}),
        logger: new MemoryLogger(race.observedClock(() => {})),
        onSpawn: (p) => {
          pid = p;
        },
      },
    );
    try {
      const used = await cpuMs(() => race.waitForFile(file, 5_000));
      expect(existsSync(file)).toBe(true);
      expect(used).toBeLessThan(150);
    } finally {
      // Stop the worker's group first, so a failed check leaves nothing running.
      // Only a group that still holds a process with this script's path is signalled.
      if (pid > 0) await killOwnedGroup(pid, script);
      await child;
    }
  }, 30_000);

  test("raceWorkers waits for a late ready file without using the CPU", async () => {
    const dir = tempDir();
    const script = join(dir, "worker.ts");
    await Bun.write(
      script,
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const barrier = process.argv[2] ?? "";
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
writeFileSync(join(barrier, "ready-0"), "");
const go = join(barrier, "go");
const nap = new Int32Array(new SharedArrayBuffer(4));
while (!require("node:fs").existsSync(go)) Atomics.wait(nap, 0, 0, 5);`,
    );
    let results: Awaited<ReturnType<typeof race.raceWorkers>> = [];
    const used = await cpuMs(async () => {
      results = await race.raceWorkers(script, [[]], join(dir, "barrier"), async () => {}, 10_000);
    });
    expect(results).toHaveLength(1);
    expect(used).toBeLessThan(150);
  }, 30_000);
});

describe("nap", () => {
  test("resolves after a short sleep", async () => {
    expect(race.nap).toBeFunction();
    expect(race.spyOnSleep).toBeFunction();
    const spy = race.spyOnSleep();
    try {
      let done = false;
      const napped = race.nap().then(() => {
        done = true;
      });
      await Promise.resolve();
      expect(spy.calls).toEqual([5]);
      expect(done).toBe(false);
      spy.release();
      await napped;
      expect(done).toBe(true);
    } finally {
      spy.restore();
    }
  });
});

describe("withDeadline", () => {
  test("a promise that never settles is rejected by name, after the deadline", async () => {
    expect(race.withDeadline).toBeFunction();
    const spy = race.spyOnTimers();
    const start = race.realClock.now();
    try {
      await expect(race.withDeadline("never", new Promise(() => {}), 200)).rejects.toThrow(
        /^never did not finish within 200 ms$/,
      );
    } finally {
      spy.restore();
    }
    const took = race.realClock.now() - start;
    expect(took).toBeGreaterThanOrEqual(190);
    expect(took).toBeLessThan(2_000);
    expect(spy.seen.fired).toBe(1);
  });

  test("a promise that resolves in time wins, and its timer is cancelled once", async () => {
    expect(race.withDeadline).toBeFunction();
    const spy = race.spyOnTimers();
    try {
      const p = race.realClock.sleep(50).then(() => 7);
      expect(await race.withDeadline("quick", p, 300)).toBe(7);
    } finally {
      spy.restore();
    }
    expect(spy.seen).toEqual({ made: 1, fired: 0, cancelled: 1 });
  });

  test("a promise that rejects keeps its own error, and its timer is cancelled once", async () => {
    expect(race.withDeadline).toBeFunction();
    const spy = race.spyOnTimers();
    const own = new Error("its own");
    try {
      const p = race.realClock.sleep(50).then(() => Promise.reject(own));
      await expect(race.withDeadline("failing", p, 300)).rejects.toBe(own);
    } finally {
      spy.restore();
    }
    expect(spy.seen).toEqual({ made: 1, fired: 0, cancelled: 1 });
  });
});

describe("budget", () => {
  test("is the worst-case sum, capped at the tier total", () => {
    expect(budgetMod.budget({ git: 1 })).toBe(70_000);
    expect(budgetMod.budget({ git: 1, calls: 2, callMs: 500 })).toBe(71_000);
    expect(budgetMod.budget({ git: 115 })).toBe(budgetMod.TIER_MS);
    expect(budgetMod.TIER_MS).toBe(130_000);
  });

  test("TIER_MS is the integration tier of scripts/test-run.sh", () => {
    const script = readFileSync(join(REPO_ROOT, "scripts", "test-run.sh"), "utf8");
    const m = /integration tier (\d+) s/.exec(script);
    expect(Number(m?.[1]) * 1000).toBe(budgetMod.TIER_MS);
  });

  test("no file's budget_s in the manifest is over the tier total", () => {
    const manifest: { file: string; budget_s: number }[] = JSON.parse(
      readFileSync(join(REPO_ROOT, "test", "integration", "manifest.json"), "utf8"),
    );
    // Files run in parallel (the sum is 300 s and more), so the claim is the cap on
    // one file's budget, not the sum.
    for (const f of manifest)
      expect({ file: f.file, ok: f.budget_s <= budgetMod.TIER_MS / 1000 }).toEqual({
        file: f.file,
        ok: true,
      });
  });
});
