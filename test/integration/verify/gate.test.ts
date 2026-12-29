import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { type tellCommand, tellCommandWith } from "../../../src/cli/messages.ts";
import { main } from "../../../src/cli/router.ts";
import { verifyCommandWithTell } from "../../../src/cli/verify.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { passedEnv } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { gateKey, gateLimitMs, timedGate } from "../../../src/verify/timed-gate.ts";
import { verifyCard } from "../../../src/verify/verify.ts";
import { pollGroup } from "../../helpers/proc.ts";
import { raceWorkers, realClock, waitForFile } from "../../helpers/race.ts";
import { SandboxRepo } from "../../helpers/sandbox-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir, withoutLiveOutputLine } from "../../helpers/tmp.ts";
import { bothStages } from "../../helpers/two-stage.ts";

/**
 * Worst case, not typical: every child process has its own 60 s deadline and a test
 * outlives them in sequence. A verify runs about 14 git calls and 4 commands; a test
 * runs at most two verifies and a fixture of 10 git calls. 40 deadlines add room for
 * cleanup.
 */
const CHILD_DEADLINE_MS = 60_000;
const SLOW = 40 * CHILD_DEADLINE_MS;
const WORKER = join(import.meta.dir, "gate-contender.worker.ts");
const NO_SUCH_PID = 2 ** 22 + 1;
const NO_BEHAVIOUR = { no_behaviour: "a refactor" };

/** The lock directory `devd verify` uses for this sandbox. */
const lockDirOf = (repo: SandboxRepo) => join(repo.home, ".devd", "locks");
const gatePath = (repo: SandboxRepo) => {
  mkdirSync(lockDirOf(repo), { recursive: true });
  return join(lockDirOf(repo), `verify-gate-${gateKey("", join(repo.dir, ".git"))}.lock`);
};

/** A clock that moves 5 ms each time it is read. */
class TickingClock extends SupervisedClock {
  override now(): number {
    this.advance(5);
    return super.now();
  }
}

async function verify(
  repo: SandboxRepo,
  clock: FakeClock,
  check: string,
  card = "MOX-1",
  tell?: typeof tellCommand,
) {
  let out = "";
  let err = "";
  const launched: number[] = [];
  const deps: CliDeps = {
    clock,
    env: repo.env(),
    cwd: repo.dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += withoutLiveOutputLine(t);
    },
    which: () => null,
    tracker: () => {
      throw new Error("devd verify never reaches a tracker");
    },
    reviewer: () => {
      throw new Error("devd verify never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
    detachRecovery: (id) => launched.push(id),
  };
  const code =
    tell === undefined
      ? await bothStages(["verify", "--card", card, "--check", check], deps)
      : await verifyCommandWithTell(tell)(["--card", card, "--check", check], deps);
  return {
    code,
    out,
    err,
    launched,
    recover: async () =>
      Promise.all(
        launched.map((id) =>
          main(["tell-recover", String(id)], { ...deps, env: passedEnv(deps.env) }),
        ),
      ),
  };
}

function storeOf(repo: SandboxRepo): Store {
  const store = Store.open(join(repo.home, ".devd", "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  return store.value;
}

function rows(repo: SandboxRepo) {
  const store = storeOf(repo);
  try {
    return store.listVerifications();
  } finally {
    store.close();
  }
}

/** The gate can be taken again at once: it was released. */
async function expectReleased(path: string) {
  const again = await acquireLock(path, { timeoutMs: 0 }, { clock: new FakeClock() });
  expect(again.ok).toBe(true);
  if (again.ok) again.value.release();
}

describe("devd verify: one gate at a time per machine", () => {
  test(
    "a free gate: verify runs as before, the lock file exists and no notice is printed",
    async () => {
      const repo = await SandboxRepo.create();
      const res = await verify(repo, new TickingClock(1_000), repo.check(NO_BEHAVIOUR));
      expect(res.code).toBe(0);
      expect(res.err).toBe("");
      expect(existsSync(gatePath(repo))).toBe(true);
    },
    SLOW,
  );

  test(
    "a held gate is waited for outside the command budget, with one notice",
    async () => {
      const repo = await SandboxRepo.create();
      // Shorter than the 90 s wait: a command clock started before the lock would time out.
      repo.config({ command_timeout_ms: 30_000 });
      const clock = new TickingClock(1_000);
      const held = await acquireLock(gatePath(repo), { timeoutMs: 0 }, { clock, label: "MOX-9" });
      if (!held.ok) throw new Error("could not hold the gate");
      clock.timer(90_000, () => held.value.release());
      const res = await verify(repo, clock, repo.check(NO_BEHAVIOUR), "MOX-2");
      expect(res.code).toBe(0);
      const lines = res.err.split("\n").filter((l) => l !== "");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("MOX-9");
      expect(lines[0]).toContain(`pid ${process.pid}`);
    },
    SLOW,
  );

  test(
    "a gate held for 60 minutes by a healthy holder is still waited for, then verify runs",
    async () => {
      const repo = await SandboxRepo.create();
      const clock = new TickingClock(1_000);
      const held = await acquireLock(gatePath(repo), { timeoutMs: 0 }, { clock, label: "MOX-9" });
      if (!held.ok) throw new Error("could not hold the gate");
      let waitingAt20 = false;
      clock.timer(20 * 60_000 + 5_000, () => {
        waitingAt20 = true;
      });
      clock.timer(60 * 60_000, () => held.value.release());
      const res = await verify(repo, clock, repo.check(NO_BEHAVIOUR), "MOX-2");
      expect(waitingAt20).toBe(true);
      expect(res.code).toBe(0);
      expect(res.err).not.toContain("gate-busy");
    },
    SLOW,
  );

  for (const { name, setup, waitS } of [
    { name: "no setup command", setup: undefined, waitS: 360 },
    { name: "a setup command", setup: ["sh", "-c", "echo setup >> setup-ran"], waitS: 450 },
  ]) {
    test(
      `the wait is 1.5 times the static stage's command timeouts: ${name}`,
      async () => {
        const repo = await SandboxRepo.create();
        repo.config({ command_timeout_ms: 60_000, ...(setup === undefined ? {} : { setup }) });
        // Released 10 s before the limit: the verify takes the gate and runs.
        const ticking = new TickingClock(1_000);
        const early = await acquireLock(gatePath(repo), { timeoutMs: 0 }, { clock: ticking });
        if (!early.ok) throw new Error("could not hold the gate");
        ticking.timer((waitS - 10) * 1000, () => early.value.release());
        const ran = await verify(repo, ticking, repo.check(NO_BEHAVIOUR), "MOX-2");
        expect(ran.code).toBe(0);
        // Still held at the limit: the verify gives up at exactly the limit.
        const setupRan = join(repo.dir, "setup-ran");
        expect(existsSync(setupRan)).toBe(setup !== undefined);
        rmSync(setupRan, { force: true });
        const frozen = new SupervisedClock(1_000);
        const held = await acquireLock(gatePath(repo), { timeoutMs: 0 }, { clock: frozen });
        if (!held.ok) throw new Error("could not hold the gate");
        const res = await verify(repo, frozen, repo.check(NO_BEHAVIOUR), "MOX-3");
        held.value.release();
        expect(res.code).toBe(1);
        expect(res.err).toContain(`gave up after ${waitS} s`);
        expect(existsSync(setupRan)).toBe(false);
      },
      SLOW,
    );
  }

  test(
    "a gate held past the longest hold limit is gate-busy: exit 1, no command started, no new row",
    async () => {
      const repo = await SandboxRepo.create();
      const marker = join(repo.scratch, "started");
      repo.config({
        lint: ["sh", "-c", `echo lint >> '${marker}'`],
        test: ["sh", "-c", `echo test >> '${marker}'`],
      });
      const clock = new SupervisedClock(1_000);
      const first = await verify(repo, clock, repo.check(NO_BEHAVIOUR));
      expect(first.code).toBe(0);
      const before = rows(repo);
      expect(before).toHaveLength(1);
      writeFileSync(marker, "");
      const held = await acquireLock(gatePath(repo), { timeoutMs: 0 }, { clock, label: "MOX-9" });
      if (!held.ok) throw new Error("could not hold the gate");
      const res = await verify(repo, clock, repo.check(NO_BEHAVIOUR));
      expect(res.code).toBe(1);
      expect(res.err).toContain("gate-busy");
      expect(res.err).toContain("MOX-9");
      expect(res.err).toContain(`pid ${process.pid}`);
      // A clock that does not tick: the wait and the held time are exact, at the 2 h cap.
      expect(res.err).toContain(
        `another verify holds the gate (MOX-9, pid ${process.pid}, held 7200 s); gave up after 7200 s`,
      );
      expect(readFileSync(marker, "utf8")).toBe("");
      expect(rows(repo)).toEqual(before);
      held.value.release();
    },
    SLOW,
  );

  test(
    "gate-busy carries the holder, the exact held time and the exact wait",
    async () => {
      const repo = await SandboxRepo.create();
      const clock = new SupervisedClock(1_000);
      const locks = tempDir();
      const held = await acquireLock(
        join(locks, `verify-gate-${gateKey("", join(repo.dir, ".git"))}.lock`),
        { timeoutMs: 0 },
        { clock, label: "MOX-9" },
      );
      if (!held.ok) throw new Error("could not hold the gate");
      const store = storeOf(repo);
      try {
        const outcome = await verifyCard(
          { card: CardId.parse("MOX-4"), checkPath: repo.check(NO_BEHAVIOUR), cwd: repo.dir },
          {
            clock,
            logger: new MemoryLogger(clock),
            env: repo.env(),
            store,
            lockDir: locks,
            notice: () => {},
          },
        );
        expect(outcome).toEqual({
          result: null,
          error: {
            kind: "gate-busy",
            holderCard: "MOX-9",
            holderPid: process.pid,
            heldMs: 7_200_000,
            waitedMs: 7_200_000,
          },
        });
      } finally {
        store.close();
        held.value.release();
      }
    },
    SLOW,
  );

  test(
    "a stale lock record with no flock held is taken over and cleared",
    async () => {
      const repo = await SandboxRepo.create();
      writeFileSync(
        gatePath(repo),
        JSON.stringify({ pid: NO_SUCH_PID, token: "dead", acquired_at: 1, label: "MOX-0" }),
      );
      const res = await verify(repo, new TickingClock(1_000), repo.check(NO_BEHAVIOUR));
      expect(res.code).toBe(0);
      expect(res.err).toBe("");
      expect(readFileSync(gatePath(repo), "utf8")).toBe("");
    },
    SLOW,
  );
});

describe("devd verify: the gate is released on every exit path", () => {
  const started = (marker: string, which: string, rest: string) => [
    "sh",
    "-c",
    `echo ${which} >> '${marker}'; ${rest}`,
  ];
  const paths: {
    name: string;
    config: (marker: string) => Record<string, unknown>;
    code: number;
    err: string;
    ran: string;
  }[] = [
    { name: "pass", config: () => ({}), code: 0, err: "", ran: "" },
    {
      name: "tests-failed",
      config: (m) => ({ test: started(m, "test", "exit 1") }),
      code: 1,
      err: "tests-failed: the test command exited with code 1",
      ran: "test\n",
    },
    {
      name: "a lint timeout",
      config: (m) => ({
        // hygiene-allow real-deadline: the command hangs until the verify gate's own 500 ms limit stops it.
        lint: started(m, "lint", "sleep 30"),
        test: started(m, "test", "exit 0"),
        command_timeout_ms: 500,
      }),
      code: 1,
      err: "lint-failed: verify: the repo's lint command timed out after 500 ms",
      ran: "lint\n",
    },
    {
      name: "host-loaded",
      config: (m) => ({ test: started(m, "test", "exit 3") }),
      code: 3,
      err: "host-loaded:",
      ran: "test\n",
    },
  ];
  for (const p of paths) {
    test(
      `after ${p.name}`,
      async () => {
        const repo = await SandboxRepo.create();
        const marker = join(repo.scratch, "ran");
        writeFileSync(marker, "");
        repo.config(p.config(marker));
        const res = await verify(repo, new TickingClock(1_000), repo.check(NO_BEHAVIOUR));
        expect(res.code).toBe(p.code);
        expect(res.err).toContain(p.err);
        // The gate was taken and the repo commands ran inside it.
        expect(existsSync(gatePath(repo))).toBe(true);
        if (p.ran !== "") expect(readFileSync(marker, "utf8")).toBe(p.ran);
        await expectReleased(gatePath(repo));
      },
      SLOW,
    );
  }

  test(
    "after the logger throws inside the verdict",
    async () => {
      const repo = await SandboxRepo.create();
      const store = storeOf(repo);
      const locks = tempDir();
      const gate = join(locks, `verify-gate-${gateKey("", join(repo.dir, ".git"))}.lock`);
      const clock = new SupervisedClock(1_000);
      // The lint command does not exist, so no child starts; once the gate is held, the
      // logger throws on the failed start. Git runs, and logs, before the gate is taken.
      repo.config({ lint: ["devd-no-such-command"] });
      const logger = new MemoryLogger(clock);
      const throwing = {
        log: (record: Parameters<MemoryLogger["log"]>[0]) => {
          if (existsSync(gate) && readFileSync(gate, "utf8") !== "") throw new Error("boom");
          logger.log(record);
        },
      };
      try {
        const run = verifyCard(
          { card: CardId.parse("MOX-3"), checkPath: repo.check(NO_BEHAVIOUR), cwd: repo.dir },
          {
            clock,
            logger: throwing,
            env: repo.env(),
            store,
            lockDir: locks,
            notice: () => {},
          },
        );
        await expect(run).rejects.toThrow("boom");
      } finally {
        store.close();
      }
      await expectReleased(gate);
    },
    SLOW,
  );
});

/** Records the start and end of the test command, and holds it until a waiting notice exists. */
const COMMAND = `#!/bin/sh
shared="$1"; me="$2"
echo "$me start $(date +%s%N)" >> "$shared/intervals"
: > "$shared/started"
i=0
while [ ! -e "$shared/notice" ] && [ "$i" -lt 600 ]; do sleep 0.05; i=$((i+1)); done
# No waiting notice means the other verify never waited: the run proves nothing.
[ -e "$shared/notice" ] || exit 1
echo "$me end $(date +%s%N)" >> "$shared/intervals"
`;

describe("devd verify: two real processes", () => {
  test(
    "never run their test commands at the same time",
    async () => {
      const root = tempDir();
      const shared = join(root, "shared");
      const locks = join(root, "locks");
      const script = join(root, "command.sh");
      writeFileSync(script, COMMAND);
      const repos = [await SandboxRepo.create(), await SandboxRepo.create()];
      for (const repo of repos)
        await repo.git(["config", "remote.origin.url", "https://example.invalid/shared.git"]);
      const argsList = repos.map((repo, i) => {
        repo.config({ lint: ["sh", script, shared, String(i)], command_timeout_ms: 60_000 });
        return [repo.dir, repo.check(NO_BEHAVIOUR), locks, shared, JSON.stringify(repo.env())];
      });
      const outs = await raceWorkers(WORKER, argsList, join(root, "barrier"), undefined, 90_000);
      expect(outs.map((o) => o.exitCode)).toEqual([0, 0]);
      const notice = readFileSync(join(shared, "notice"), "utf8").trim().split("\n");
      expect(notice).toHaveLength(1);
      // Worker 1 starts only after worker 0's command runs, so worker 0 holds the gate.
      expect(notice[0]).toMatch(
        /^devd verify: waiting for the gate held by MOX-1 \(pid \d+, \d+s\)$/,
      );
      const times = new Map<string, bigint>();
      for (const line of readFileSync(join(shared, "intervals"), "utf8").trim().split("\n")) {
        const [who, what, at] = line.split(" ");
        times.set(`${who}-${what}`, BigInt(at ?? "0"));
      }
      expect(times.size).toBe(4);
      const [s0, e0, s1, e1] = [
        times.get("0-start"),
        times.get("0-end"),
        times.get("1-start"),
        times.get("1-end"),
      ];
      if (s0 === undefined || e0 === undefined || s1 === undefined || e1 === undefined) {
        throw new Error("missing times");
      }
      const overlap = s0 < e1 && s1 < e0;
      expect(overlap).toBe(false);
    },
    SLOW,
  );
});

describe("timed repo gate real process acceptance", () => {
  test("an expired holder kills a real process group and a waiter can then acquire", async () => {
    const root = tempDir();
    const path = join(root, "timed.lock");
    const logger = new MemoryLogger(realClock);
    const notices: string[] = [];
    const result = await timedGate(
      {
        clock: realClock,
        limitMs: gateLimitMs(200),
        acquire: () => acquireLock(path, { timeoutMs: 0 }, { clock: realClock }),
        notice: (line) => void (withoutLiveOutputLine(line) !== "" && notices.push(line)),
        onTimeout: async () => {
          throw new Error("holder never waits");
        },
      },
      () =>
        run(
          {
            cmd: "sh",
            // hygiene-allow real-deadline: this real child must remain blocked until the holder watchdog kills its group.
            args: ["-c", `sleep 20 & echo $! > "${join(root, "grandchild")}"; wait`],
            purpose: "prove timed gate kills actual owned children",
            // hygiene-allow real-deadline: independent safety deadline if the holder watchdog regresses.
            timeoutMs: 10000,
          },
          { clock: realClock, logger },
        ),
      async (value, expired) => {
        expect(expired).toBe(true);
        const contender = await acquireLock(path, { timeoutMs: 0 }, { clock: realClock });
        expect(contender.ok).toBe(false);
        return value;
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok || !result.value.ok) throw new Error("real child never started");
    expect(result.value.value.exitCode).not.toBe(0);
    expect(result.value.value.timedOut).toBe(false);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("exceeded 300 ms");
    const pid = result.value.value.pid;
    expect(() => process.kill(pid, 0)).toThrow();
    const grandchild = Number(readFileSync(join(root, "grandchild"), "utf8").trim());
    expect(grandchild).toBeGreaterThan(1);
    // The whole group, including the recorded grandchild, must be gone.
    expect(await pollGroup(pid, (members) => members.length === 0)).toEqual([]);
    await expectReleased(path);
  }, 15000);
});

const LINT = "verify: the repo's lint command";
const TEST = "verify: the repo's test command";

/** A fake clock, and deps whose logger moves it by `step.ms` when the named command ends. */
function steppedDeps(repo: SandboxRepo, store: Store, locks: string) {
  const clock = new SupervisedClock(1000);
  const memory = new MemoryLogger(clock);
  const notices: string[] = [];
  const step = { purpose: TEST, ms: 0 };
  const deps = {
    clock,
    logger: {
      log: (record: Parameters<MemoryLogger["log"]>[0]) => {
        memory.log(record);
        if (record.kind === "process" && record.purpose === step.purpose) clock.advance(step.ms);
      },
    },
    env: repo.env(),
    store,
    lockDir: locks,
    notice: (line: string) => void (withoutLiveOutputLine(line) !== "" && notices.push(line)),
    reviewPassed: async () => true,
  };
  return { clock, deps, notices, step };
}

const timeFiles = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".time.json"));

test(
  "a full run longer than 1.5 times a stored 10 ms sample passes",
  async () => {
    const repo = await SandboxRepo.create();
    const store = storeOf(repo);
    const locks = tempDir();
    const time = join(locks, `verify-gate-${gateKey("", join(repo.dir, ".git"))}.time.json`);
    writeFileSync(time, "10");
    const { deps, notices, step } = steppedDeps(repo, store, locks);
    const input = {
      card: CardId.parse("MOX-5"),
      checkPath: repo.check(NO_BEHAVIOUR),
      cwd: repo.dir,
    };
    try {
      expect((await verifyCard(input, deps)).error).toBeNull();
      step.ms = 200;
      const full = await verifyCard({ ...input, stage: "full" }, deps);
      expect(full.error).toBeNull();
      expect(full.result?.passed).toBe(true);
      expect(full.result?.run_ms).toBe(200);
      expect(notices).toEqual([]);
      expect(readFileSync(time, "utf8")).toBe("10");
    } finally {
      store.close();
    }
  },
  SLOW,
);

test(
  "a passed full run that ran tests writes no time file",
  async () => {
    const repo = await SandboxRepo.create();
    const marker = join(repo.scratch, "test-ran");
    repo.config({ test: ["sh", "-c", `echo ran >> '${marker}'`] });
    const store = storeOf(repo);
    const locks = tempDir();
    const { deps, step } = steppedDeps(repo, store, locks);
    const input = {
      card: CardId.parse("MOX-5"),
      checkPath: repo.check(NO_BEHAVIOUR),
      cwd: repo.dir,
    };
    try {
      expect((await verifyCard(input, deps)).error).toBeNull();
      step.ms = 200;
      const full = await verifyCard({ ...input, stage: "full" }, deps);
      expect(full.result?.passed).toBe(true);
      expect(full.result?.run_ms).toBe(200);
      expect(readFileSync(marker, "utf8")).toContain("ran\n");
      // The gate used this directory: its lock file is here.
      expect(readdirSync(locks).some((f) => f.endsWith(".lock"))).toBe(true);
      expect(timeFiles(locks)).toEqual([]);
    } finally {
      store.close();
    }
  },
  SLOW,
);

describe("the hold limit is 1.5 times the summed command timeouts of the stage", () => {
  // Odd, so the limit of one command is rounded up.
  const TIMEOUT_MS = CHILD_DEADLINE_MS + 1;
  const stages: {
    name: string;
    commands: number;
    stage: "static" | "full";
    e2e: boolean;
    purpose: string;
  }[] = [
    { name: "static", commands: 4, stage: "static", e2e: false, purpose: LINT },
    { name: "full", commands: 1, stage: "full", e2e: false, purpose: TEST },
    { name: "full with e2e", commands: 2, stage: "full", e2e: true, purpose: TEST },
  ];
  for (const s of stages) {
    test(
      `${s.name}: a run at the limit is stopped, and the next run 1 ms under it passes`,
      async () => {
        const limit = Math.ceil(1.5 * s.commands * TIMEOUT_MS);
        const repo = await SandboxRepo.create();
        repo.config({
          command_timeout_ms: TIMEOUT_MS,
          ...(s.e2e ? { verify: { e2e_cmd: "true" } } : {}),
        });
        const store = storeOf(repo);
        const { deps, notices, step } = steppedDeps(repo, store, tempDir());
        const input = {
          card: CardId.parse("MOX-5"),
          checkPath: repo.check(NO_BEHAVIOUR),
          cwd: repo.dir,
        };
        try {
          if (s.stage === "full") expect((await verifyCard(input, deps)).error).toBeNull();
          step.purpose = s.purpose;
          step.ms = limit;
          const stopped = await verifyCard({ ...input, stage: s.stage }, deps);
          expect(stopped.error).toEqual({
            kind: "interrupted",
            detail: `gate holder exceeded ${limit} ms`,
            output: "",
          });
          expect(stopped.result?.passed).toBe(false);
          expect(notices).toHaveLength(1);
          expect(notices[0]).toContain(`gate holder exceeded ${limit} ms`);
          // The gate was released: the same lock directory serves the next run.
          step.ms = limit - 1;
          const passed = await verifyCard({ ...input, stage: s.stage }, deps);
          expect(passed.error).toBeNull();
          expect(passed.result?.passed).toBe(true);
          expect(passed.result?.run_ms).toBe(limit - 1);
          expect(notices).toHaveLength(1);
        } finally {
          store.close();
        }
      },
      SLOW,
    );
  }
});

test(
  "admission wait does not count against the hold limit of a full run",
  async () => {
    const repo = await SandboxRepo.create();
    const limit = Math.ceil(1.5 * CHILD_DEADLINE_MS);
    const admissionMs = 50_000;
    const ready = join(repo.scratch, "admission-ready");
    const go = join(repo.scratch, "admission-go");
    repo.config({
      command_timeout_ms: CHILD_DEADLINE_MS,
      test: [
        "sh",
        "-c",
        // hygiene-allow real-deadline: a file handshake, not elapsed time, releases the command.
        `printf 'waiting\\n' > "$DEVD_TEST_ADMISSION_FILE"; touch "${ready}"; while [ ! -f "${go}" ]; do sleep 0.01; done; printf 'done\\t${admissionMs}\\n' > "$DEVD_TEST_ADMISSION_FILE"`,
      ],
    });
    const store = storeOf(repo);
    const { clock, deps, notices, step } = steppedDeps(repo, store, tempDir());
    const input = {
      card: CardId.parse("MOX-5"),
      checkPath: repo.check(NO_BEHAVIOUR),
      cwd: repo.dir,
    };
    try {
      expect((await verifyCard(input, deps)).error).toBeNull();
      // After the command ends, the run is 1 ms under the limit only if admission is excluded.
      step.ms = limit - 1;
      const pending = verifyCard({ ...input, stage: "full" }, deps);
      try {
        await waitForFile(ready);
        clock.advance(admissionMs);
      } finally {
        writeFileSync(go, "");
      }
      const admitted = await pending;
      expect(admitted.error).toBeNull();
      expect(admitted.result?.passed).toBe(true);
      expect(admitted.result?.gate_wait_ms).toBe(admissionMs);
      expect(admitted.result?.run_ms).toBe(limit - 1);
      expect(notices).toEqual([]);
    } finally {
      store.close();
    }
  },
  SLOW,
);

test(
  "real verify CLI polls a held repo gate and queues exactly one message for EM",
  async () => {
    const repo = await SandboxRepo.create();
    class PollClock extends SupervisedClock {
      polls = 0;
      override async sleep(ms: number) {
        this.polls++;
        await super.sleep(ms);
      }
    }
    const clock = new PollClock(1000);
    const held = await acquireLock(gatePath(repo), { timeoutMs: 0 }, { clock, label: "MOX-9" });
    if (!held.ok) throw new Error("fixture lock");
    try {
      const result = await verify(
        repo,
        clock,
        repo.check(NO_BEHAVIOUR),
        "MOX-6",
        tellCommandWith(async () => {
          throw new Error("tell must continue through the detached child route");
        }),
      );
      expect(result.code).toBe(1);
      expect(result.err).toContain("gate-busy");
      expect(clock.polls).toBeGreaterThan(100);
      expect(result.launched).toEqual([]);
      expect(await result.recover()).toEqual([]);
      const store = storeOf(repo);
      try {
        const messages = store.messagesOf(["em"]);
        expect(messages).toHaveLength(1);
        expect(messages[0]?.to_addr).toBe("em");
      } finally {
        store.close();
      }
    } finally {
      held.value.release();
    }
  },
  SLOW,
);

test(
  "initial full calibration allows both individually valid command deadlines",
  async () => {
    const repo = await SandboxRepo.create();
    repo.config({ command_timeout_ms: 200, verify: { e2e_cmd: "true" } });
    const clock = new SupervisedClock(1000);
    const store = storeOf(repo);
    const memory = new MemoryLogger(clock);
    const deps = {
      clock,
      logger: {
        log: (record: Parameters<MemoryLogger["log"]>[0]) => {
          memory.log(record);
          if (
            record.kind === "process" &&
            (record.purpose === "verify: the repo's test command" ||
              record.purpose === "verify: the e2e command")
          )
            clock.advance(200);
        },
      },
      env: repo.env(),
      store,
      lockDir: tempDir(),
      notice: () => {},
      reviewPassed: async () => true,
    };
    const input = {
      card: CardId.parse("MOX-10"),
      checkPath: repo.check(NO_BEHAVIOUR),
      cwd: repo.dir,
    };
    try {
      expect((await verifyCard(input, deps)).error).toBeNull();
      const result = await verifyCard({ ...input, stage: "full" }, deps);
      expect(result.error).toBeNull();
      expect(result.result?.passed).toBe(true);
      expect(result.result?.run_ms).toBe(400);
    } finally {
      store.close();
    }
  },
  SLOW,
);

test(
  "verifyCard records only actual run time after a held gate is released",
  async () => {
    const repo = await SandboxRepo.create();
    let release = () => {};
    class ReleasingClock extends SupervisedClock {
      override async sleep(ms: number) {
        await super.sleep(ms);
        if (this.now() >= 1500) release();
      }
    }
    const clock = new ReleasingClock(1000);
    const held = await acquireLock(gatePath(repo), { timeoutMs: 0 }, { clock, label: "MOX-9" });
    if (!held.ok) throw new Error("fixture lock");
    release = held.value.release;
    const store = storeOf(repo);
    const memory = new MemoryLogger(clock);
    try {
      const result = await verifyCard(
        {
          card: CardId.parse("MOX-11"),
          checkPath: repo.check(NO_BEHAVIOUR),
          cwd: repo.dir,
        },
        {
          clock,
          logger: {
            log: (record) => {
              memory.log(record);
              if (record.kind === "process" && record.purpose === "verify: the repo's lint command")
                clock.advance(149);
            },
          },
          env: repo.env(),
          store,
          lockDir: lockDirOf(repo),
          notice: () => {},
        },
      );
      expect(result.error).toBeNull();
      expect(result.result?.gate_wait_ms).toBe(500);
      expect(result.result?.run_ms).toBe(149);
    } finally {
      release();
      store.close();
    }
  },
  SLOW,
);
