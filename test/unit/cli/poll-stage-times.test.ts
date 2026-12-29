import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import * as queued from "../../../src/cli/sessions.ts";
import * as tickMod from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as sweep from "../../../src/machines/sweep.ts";
import * as diskCheck from "../../../src/poll/disk-check.ts";
import * as gateCheck from "../../../src/poll/gate-drift.ts";
import * as loginCheck from "../../../src/poll/login-check.ts";
import * as ownerPush from "../../../src/poll/owner-push.ts";
import * as ownerReply from "../../../src/poll/owner-reply.ts";
import * as pollMod from "../../../src/poll/poll.ts";
import * as retroSolveStart from "../../../src/poll/retro-solve-start.ts";
import * as specCap from "../../../src/poll/spec-cap-reminders.ts";
import * as worktreeSweepStart from "../../../src/poll/worktree-sweep-start.ts";
import * as lifecycle from "../../../src/sessions/lifecycle.ts";
import * as pruning from "../../../src/sessions/prune.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

afterEach(() => {
  mock.restore();
});

const CONFIG: Config = { claude_model: "m", machines: {}, projects: { p1: { repo: "/r/o/one" } } };
const STAGES = [
  "projectStages",
  "spec cap reminders",
  "pollOnce",
  "checkSessions",
  "owner push",
  "owner reply",
  "disk check",
  "sweep",
  "tick",
  "login check",
  "session prune",
  "gate check",
  "retro solve",
  "worktree sweep",
];

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(100 * 24 * 60 * 60_000);
  const deps: CliDeps = {
    clock,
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
  const lines = (): { stage: string; duration_ms: number }[] => {
    let text = "";
    try {
      text = readFileSync(join(home, ".devd", "devd.log"), "utf8");
    } catch {
      return [];
    }
    return text
      .split("\n")
      .filter((l) => l.includes('"poll_stage"'))
      .map((l) => JSON.parse(l));
  };
  return { deps, clock, lines };
}

describe("devd poll logs the wall time of each stage", () => {
  test("every stage has one line with the clock time that stage took", async () => {
    const t = setup();
    // Each real stage runs its own code on the fixture store; a wrapper then moves the fake
    // clock by a distinct amount for that stage (1 s, 2 s, ... by position).
    const cost = (name: string) => (STAGES.indexOf(name) + 1) * 1000;
    const after = (stage: string) => t.clock.advance(cost(stage));
    const sync =
      <A extends unknown[], R>(f: (...a: A) => R, stage: string) =>
      (...a: A): R => {
        const r = f(...a);
        after(stage);
        return r;
      };
    const wrapped =
      <A extends unknown[], R>(f: (...a: A) => Promise<R>, stage: string) =>
      async (...a: A): Promise<R> => {
        const r = await f(...a);
        after(stage);
        return r;
      };
    const w0 = wrapped(queued.projectStages, "projectStages");
    const w1 = sync(specCap.specCapReminders, "spec cap reminders");
    const w2 = wrapped(pollMod.pollOnce, "pollOnce");
    const w3 = wrapped(lifecycle.refreshSessions, "checkSessions");
    const w4 = wrapped(ownerPush.pushOwnerMessages, "owner push");
    const w5 = wrapped(ownerReply.readOwnerReplies, "owner reply");
    const w6 = wrapped(sweep.sweepMachines, "sweep");
    const wDisk = sync(diskCheck.checkDisk, "disk check");
    const w7 = wrapped(tickMod.tickPass, "tick");
    const w8 = wrapped(loginCheck.checkLogins, "login check");
    const w9 = wrapped(pruning.pruneSessions, "session prune");
    const w10 = wrapped(gateCheck.runGateCheck, "gate check");
    const w11 = sync(retroSolveStart.startSolveChildren, "retro solve");
    const w12 = sync(worktreeSweepStart.startWorktreeSweep, "worktree sweep");
    spyOn(queued, "projectStages").mockImplementation(w0);
    spyOn(diskCheck, "checkDisk").mockImplementation(wDisk);
    spyOn(specCap, "specCapReminders").mockImplementation(w1);
    spyOn(pollMod, "pollOnce").mockImplementation(w2);
    spyOn(lifecycle, "refreshSessions").mockImplementation(w3);
    spyOn(ownerPush, "pushOwnerMessages").mockImplementation(w4);
    spyOn(ownerReply, "readOwnerReplies").mockImplementation(w5);
    spyOn(sweep, "sweepMachines").mockImplementation(w6);
    spyOn(tickMod, "tickPass").mockImplementation(w7);
    spyOn(loginCheck, "checkLogins").mockImplementation(w8);
    spyOn(pruning, "pruneSessions").mockImplementation(w9);
    spyOn(gateCheck, "runGateCheck").mockImplementation(w10);
    spyOn(retroSolveStart, "startSolveChildren").mockImplementation(w11);
    spyOn(worktreeSweepStart, "startWorktreeSweep").mockImplementation(w12);
    const code = await main(["poll"], t.deps);
    expect(code).toBe(0);
    const lines = t.lines();
    expect(lines.map((l) => l.stage)).toEqual(STAGES);
    expect(lines.map((l) => l.duration_ms)).toEqual(STAGES.map(cost));
  });

  test("a second poll logs its own times, not the first poll's", async () => {
    const t = setup();
    let step = 5000;
    spyOn(gateCheck, "runGateCheck").mockImplementation(async () => {
      t.clock.advance(step);
    });
    await main(["poll"], t.deps);
    step = 7000;
    await main(["poll"], t.deps);
    const gate = t.lines().filter((l) => l.stage === "gate check");
    expect(gate.map((l) => l.duration_ms)).toEqual([5000, 7000]);
  });
});
