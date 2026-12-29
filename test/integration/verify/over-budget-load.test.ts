import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { verifyCard } from "../../../src/verify/verify.ts";
import { SandboxRepo } from "../../helpers/sandbox-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { bothStages } from "../../helpers/two-stage.ts";

const CARD = "MOX-1";
const CORES = 4;
/** The step budget of these tests, in s; the real budgets are checked in the unit tier. */
const BUDGET_S = 0.3;
const GIT_MS = 4_000;
const COMMAND_MS = 4_000;
/**
 * Longest chain in one test: one verify of 6 git calls of 4 s and one 4 s step command
 * (28 s), plus the fixture's own git calls (10 of 10 s, in the shared sandbox helper):
 * 128 s, under the 130 s of this file's budget.
 */
const SLOW = 130_000;

/** A step that waits until the load sample is taken, then prints what a killed step prints. */
const waitForSample = (release: string) => `while [ ! -f '${release}' ]; do sleep 0.1; done`;
const lintKill = (release: string) =>
  `${waitForSample(release)}; echo 'lint FAILED: over its 60 s budget; killed'; exit 1`;
const lintError = (release: string) =>
  `echo '-- biome: FAIL'; ${waitForSample(release)}; echo 'lint FAILED: over its 60 s budget'; exit 1`;
const gateKill = (release: string) =>
  `${waitForSample(release)}; echo 'the gate passed its ceiling'; exit 1`;
const LINT_FAIL = "echo '-- biome: FAIL'; exit 1";

/** `startReads` is the number of reads before the one at the budget point: one at each verify call's start and one per step start. */
type Sample = { values: number[]; release?: string; startReads?: number };

async function verify(repo: SandboxRepo, sample: Sample) {
  let reads = 0;
  const deps: CliDeps = {
    clock: new SupervisedClock(1_000),
    env: repo.env(),
    cwd: repo.dir,
    out: () => {},
    err: () => {},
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
    gitTimeoutMs: GIT_MS,
    verifyCard: (input, vdeps) =>
      verifyCard(input, {
        ...vdeps,
        cores: CORES,
        budgetsS: { lint: BUDGET_S, test: BUDGET_S },
        // Each call takes the next value; the last one repeats.
        loadAverage: () => {
          // The reads before the budget point are the step starts. The step waits for the file that the read at
          // the budget point writes, so that sample is taken while the step still runs.
          reads += 1;
          if (reads > (sample.startReads ?? 2) && sample.release !== undefined)
            writeFileSync(sample.release, "");
          return (sample.values.length > 1 ? sample.values.shift() : sample.values[0]) ?? 0;
        },
      }),
  };
  const check = repo.check({ no_behaviour: "a docs change" });
  return bothStages(["verify", "--card", CARD, "--check", check], deps);
}

function budget(repo: SandboxRepo) {
  return withStore(repo, (s) => ({
    failures: s.verifyBudget(CardId.parse(CARD)).failures,
    reasons: s.eventsOfKind("verify.released").map((e) => e.data.reason),
  }));
}

function withStore<T>(repo: SandboxRepo, fn: (store: Store) => T): T {
  const s = Store.open(join(repo.home, ".devd", "devd.db"), new FakeClock());
  if (!s.ok) throw new Error(s.error.kind);
  try {
    return fn(s.value);
  } finally {
    s.value.close();
  }
}

/** A repo whose card has 2 failed verifies. */
async function seeded(): Promise<{ repo: SandboxRepo; release: string }> {
  const repo = await SandboxRepo.create();
  withStore(repo, (s) => {
    for (let i = 0; i < 2; i++) {
      const { admitted } = s.admitVerify(CardId.parse(CARD));
      if (admitted === null) throw new Error("the seed verify was refused");
      s.settleVerify(CardId.parse(CARD), admitted, true);
    }
  });
  expect(budget(repo).failures).toBe(2);
  return { repo, release: join(repo.dir, ".devd", "release") };
}

describe("devd verify: a step over budget on a loaded host", () => {
  test(
    "a lint step over budget on a loaded host is load and leaves the count at 2",
    async () => {
      const { repo, release } = await seeded();
      repo.config({ lint: ["sh", "-c", lintKill(release)], command_timeout_ms: COMMAND_MS });
      // The host is busy at the start and when the budget runs out, and quiet afterwards.
      const code = await verify(repo, { values: [CORES + 2, CORES + 2, CORES + 2, 0], release });
      expect(code).toBe(3);
      expect(budget(repo)).toEqual({ failures: 2, reasons: ["load"] });
    },
    SLOW,
  );

  test(
    "the same step with the load at the core count ends at lint and leaves the count at 2",
    async () => {
      const { repo, release } = await seeded();
      repo.config({ lint: ["sh", "-c", lintKill(release)], command_timeout_ms: COMMAND_MS });
      expect(await verify(repo, { values: [CORES], release })).toBe(1);
      expect(budget(repo).failures).toBe(2);
    },
    SLOW,
  );

  test(
    "a lint error on a loaded host ends at lint and leaves the count at 2",
    async () => {
      const { repo, release } = await seeded();
      repo.config({ lint: ["sh", "-c", LINT_FAIL], command_timeout_ms: COMMAND_MS });
      expect(await verify(repo, { values: [CORES + 2], release })).toBe(1);
      expect(budget(repo).failures).toBe(2);
    },
    SLOW,
  );

  test(
    "an over-budget lint step that reports an error leaves the count at 2 on a loaded host",
    async () => {
      const { repo, release } = await seeded();
      repo.config({ lint: ["sh", "-c", lintError(release)], command_timeout_ms: COMMAND_MS });
      expect(await verify(repo, { values: [CORES + 2], release })).toBe(1);
      expect(budget(repo).failures).toBe(2);
    },
    SLOW,
  );

  test(
    "a test gate over its ceiling on a loaded host is load and leaves the count at 2",
    async () => {
      const { repo, release } = await seeded();
      repo.config({
        lint: ["sh", "-c", "exit 0"],
        test: ["sh", "-c", gateKill(release)],
        command_timeout_ms: COMMAND_MS,
      });
      expect(
        await verify(repo, {
          values: [CORES + 2, CORES + 2, CORES + 2, CORES + 2, CORES + 2, 0],
          release,
          startReads: 4,
        }),
      ).toBe(3);
      expect(budget(repo)).toEqual({ failures: 2, reasons: [undefined, "load"] });
    },
    SLOW,
  );
});
