import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { timed } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

/** The phases of one project pass with no session rows: every rule runs once. */
const PROJECT_PHASES = [
  "capabilities",
  "deferredWake",
  "loadUse",
  "liftAfterParks",
  "project",
  "rules",
  "escalate",
  "readRows",
  "resumeRules",
  "stopFinished",
  "stopLanded",
  "stopIdleNoWork",
  "holdOwnerNeeds",
  "wakeClearedWaits",
  "closeParents",
  "groomPass",
  "nudgeIdleEngineer",
  "cardSpendCap",
  "checkTodoCards",
  "rehearsals",
  "verifyLanded",
  "orphanVms",
  "diskUse",
  "machineHealth",
  "stopIdleEngineer",
  "stopNoProgress",
  "stopWaiting",
  "resumeCleared",
  "recoverReviewed",
  "refuseTodo",
  "releaseGate",
  "handOffVerifierEdits",
  "stopContextLimit",
  "restartGoneTl",
  "fillStranded",
  "strandedBlockers",
  "wakeIdleTl",
  "wakeReadyLow",
  "wakeParentsWithMail",
  "finishLanded",
  "closeoutHandoff",
  "staleCards",
  "stalePrices",
  "roundSignal",
  "bunPin",
  "ciFailures",
  "stuckMilestone",
  "symptomPass",
  "idleWork",
  "stoppedWorkerFlags",
  "parkExpiry",
  "runStagingDeploys",
  "runStagingDeploys.setup",
  "tellStaleReaders",
  "remindProposals",
  "runVerifyResets",
  "syncRelease",
  "tellReleaseDue",
  "launchMatrix",
  "milestoneSetNotices",
  "tellMatrixResults",
  "wakeWaitingEngineers",
];

type Phase = { phase: string; project?: string; duration_ms: number };

describe("timed", () => {
  test("reports the wall time of the body, also when it throws", async () => {
    const clock = new FakeClock(1_000);
    const seen: [string, string | null, number][] = [];
    const ctx = {
      life: { clock },
      phase: (p: string, r: string | null, ms: number) => seen.push([p, r, ms]),
    };
    expect(
      await timed(ctx, "a", null, async () => {
        clock.advance(250);
        return 7;
      }),
    ).toBe(7);
    const boom = new Error("boom");
    const thrown = await timed(ctx, "b", "p1", async () => {
      clock.advance(40);
      throw boom;
    }).catch((e: unknown) => e);
    expect(thrown).toBe(boom);
    expect(seen).toEqual([
      ["a", null, 250],
      ["b", "p1", 40],
    ]);
  });

  test("a clock that throws leaves the body to run untimed", async () => {
    const seen: string[] = [];
    const ctx = {
      life: {
        clock: {
          now: (): number => {
            throw new Error("no clock");
          },
        },
      },
      phase: (p: string) => seen.push(p),
    };
    let ran = false;
    expect(
      await timed(ctx, "a", null, () => {
        ran = true;
        return 5;
      }),
    ).toBe(5);
    expect(ran).toBe(true);
    expect(seen).toEqual([]);
  });

  test("a phase sink that throws does not change the result", async () => {
    const clock = new FakeClock(1_000);
    const ctx = {
      life: { clock },
      phase: () => {
        throw new Error("disk full");
      },
    };
    expect(await timed(ctx, "a", null, () => 3)).toBe(3);
    const boom = new Error("boom");
    const thrown = await timed(ctx, "b", null, () => {
      throw boom;
    }).catch((e: unknown) => e);
    expect(thrown).toBe(boom);
  });
});

describe("devd tick logs the wall time of each phase", () => {
  test("pass phases and the rules of a project each get a tick_phase line", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const config: Config = {
      claude_model: "m",
      machines: {},
      projects: { p1: { repo: "/r/o/one" } },
    };
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
    const deps: CliDeps = {
      clock: new FakeClock(100 * 24 * 60 * 60_000),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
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
    };
    await main(["tick"], deps);
    const lines: Phase[] = readFileSync(join(home, ".devd", "devd.log"), "utf8")
      .split("\n")
      .filter((l) => l.includes('"tick_phase"'))
      .map((l) => JSON.parse(l));
    const pass = lines.filter((l) => l.project === undefined).map((l) => l.phase);
    expect([...pass].sort()).toEqual(
      [
        "expireDecisions",
        "retention",
        "deliverPending",
        "checkHqUnits",
        "checkOrphans",
        "cleanDone",
        "nudgePrompts",
        "providerLimit",
        "publishOpenCards",
        "baseRed",
        "askForDigest",
        "remindOwnerRequests",
        "gapAudit",
        "limitProbe",
        "backfillStages",
        "retro",
        "reviewDecisions",
        "audit",
        "blockers",
      ].sort(),
    );
    for (const l of lines) expect([undefined, "p1"]).toContain(l.project);
    const p1 = lines.filter((l) => l.project === "p1").map((l) => l.phase);
    // Every phase of a project pass that ran has exactly one line.
    expect([...p1].sort()).toEqual([...PROJECT_PHASES].sort());
    expect(p1.indexOf("releaseMerged")).toBeLessThan(p1.indexOf("nudgeIdleEngineer"));
    expect(p1.indexOf("nudgeIdleEngineer")).toBeLessThan(p1.indexOf("stopIdleEngineer"));
    expect(p1.indexOf("stopIdleEngineer")).toBeLessThan(p1.indexOf("resumeRules"));
    for (const l of lines) expect(l.duration_ms).toBeGreaterThanOrEqual(0);
  });
});
