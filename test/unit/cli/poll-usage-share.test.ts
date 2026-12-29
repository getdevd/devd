import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import * as tick from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionError } from "../../../src/sessions/runner.ts";
import { TICK_PASS_BUDGET_MS } from "../../../src/tick/calls.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

afterEach(() => {
  mock.restore();
});

const SEC = 1000;
const T = 100 * 24 * 60 * 60_000;
const COMMIT = "b".repeat(40);
const CONFIG: Config = {
  claude_model: "m",
  machines: {
    far: {
      slots: 1,
      ssh: { host: "far.tail.net", user: "dev", key: "/keys/id" },
      provider: { kind: "gce", project: "p", zone: "z", instance: "far", account: "a@b.c" },
    },
  },
  connections: {
    c1: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "KEY_C1",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/o/one", connection: "c1" } },
};
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

const flush = () => new Promise<void>((r) => setImmediate(r));

/** Releases the fake waits and moves the fake clock until `ended`, for a bounded number of rounds. */
async function drain(clock: FakeClock, waits: (() => void)[], ended: () => boolean) {
  for (let i = 0; i < 20 && !ended(); i++) {
    for (const release of waits.splice(0)) release();
    await flush();
    clock.advance(300 * SEC);
  }
}

/** Moves the fake clock by `step` up to `rounds` times, until `ended` is true. */
async function stepUntil(clock: FakeClock, step: number, rounds: number, ended: () => boolean) {
  for (let i = 0; i < rounds && !ended(); i++) {
    await flush();
    await flush();
    if (ended()) break;
    clock.advance(step);
  }
}

describe("devd poll with slow final-usage reads", () => {
  test("the tick runs, the landed card reaches Done and the poll exits 0", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const keyFile = join(home, "linear.key");
    writeFileSync(keyFile, "sentinel-linear-key\n");
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ ...CONFIG, linear: { key_file: keyFile } }),
    );
    const clock = new FakeClock(T);
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const seed = opened.value;
    for (const id of ["g1", "g2", "g3", "g4"])
      seed.insertSession({
        session_id: id,
        name: `eng:${id}`,
        role: "engineer",
        card_id: id,
        project: "p1",
        machine: "hq",
        runtime: "claude",
        handle: id,
        cwd: "/nonexistent",
        status: "gone",
        started_at: T - 1000,
      });
    seed.insertSession({
      session_id: "live-far",
      name: "eng:far",
      role: "engineer",
      card_id: "far",
      project: "p1",
      machine: "far",
      runtime: "claude",
      handle: "live-far",
      cwd: "/nonexistent",
      status: "running",
      started_at: T - 1000,
    });
    seed.insertSession({
      session_id: "gone-far",
      name: "eng:gone-far",
      role: "engineer",
      card_id: "gone-far",
      project: "p1",
      machine: "far",
      runtime: "claude",
      handle: "gone-far",
      cwd: "/nonexistent",
      status: "gone",
      started_at: T - 1000,
    });
    seed.appendEvent("card.landed", { card: "A-1", connection: "c1" });
    seed.recordLanding(CardId.parse("A-1"), COMMIT);
    seed.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: COMMIT,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    seed.close();

    const reads: string[] = [];
    const waits: (() => void)[] = [];
    const stopped = { on: false };
    class Slow extends StubRunner {
      override async usage(s?: { sessionId: string }) {
        if (stopped.on) return err<SessionError>({ kind: "usage-failed", detail: "test stopped" });
        reads.push(s?.sessionId ?? "?");
        await new Promise<void>((resolve) => {
          waits.push(resolve);
          clock.timer(20 * SEC, resolve);
        });
        return ok(null);
      }
    }
    const tracker = new FakeTracker(STATES);
    tracker.put("A-1", "In Review");
    const { factory } = fakeFactory({ c1: tracker });
    const deps: CliDeps = {
      clock,
      env: { HOME: home, KEY_C1: "k" },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: (c) => (c === "claude" ? "/bin/claude" : null),
      probe: fakeProbe(),
      tracker: (...args) => {
        if (stopped.on) throw new Error("test stopped");
        return factory(...args);
      },
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => new Slow(),
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
      exec: async (req) => {
        const stopped = (req.args ?? []).includes("describe");
        return ok({
          pid: 1,
          exitCode: stopped ? 0 : 1,
          signal: null,
          timedOut: false,
          stdout: stopped ? JSON.stringify({ status: "TERMINATED" }) : "",
          stderr: "",
          truncated: false,
          durationMs: 0,
        });
      },
    };
    let tickedAfter = -1;
    let tickLeft = -1;
    const realTick = tick.tickPass;
    spyOn(tick, "tickPass").mockImplementation(async (...args) => {
      tickedAfter = clock.now() - T;
      tickLeft = args[4]?.remainingMs() ?? -1;
      return await realTick(...args);
    });

    const result: { code?: number } = {};
    const run = main(["poll"], deps).then((c) => {
      result.code = c;
    });
    try {
      await stepUntil(clock, 5 * SEC, 80, () => result.code !== undefined);
      // A stuck poll fails here and not by a hang.
      expect(result.code).toBeDefined();
    } finally {
      // Push a stuck poll past every deadline; a poll that ended needs nothing more.
      await stepUntil(clock, 300 * SEC, 5, () => result.code !== undefined);
      // Release every fake usage wait the test owns, then drain and await the poll.
      for (let i = 0; i < 20 && result.code === undefined; i++) {
        for (const release of waits.splice(0)) release();
        await flush();
        clock.advance(300 * SEC);
      }
      // Stop the test-owned dependencies: every fake now fails at once, then await the poll.
      stopped.on = true;
      await drain(clock, waits, () => result.code !== undefined);
      await run;
    }
    await run;
    expect(reads).not.toContain("gone-far");
    expect(reads.length).toBeLessThanOrEqual(2);
    expect(tickedAfter).toBeGreaterThanOrEqual(0);
    // The first slow read is cut at the 5 s read limit and its machine gets no more reads;
    // the test clock steps 5 s at a time.
    expect(reads).toEqual(["g1"]);
    expect(tickedAfter).toBeGreaterThanOrEqual(5 * SEC);
    expect(tickedAfter).toBeLessThanOrEqual(10 * SEC);
    // The real tick gets the rest of its pass budget.
    expect(tickLeft).toBeGreaterThanOrEqual(TICK_PASS_BUDGET_MS - 10 * SEC);
    expect(tickLeft).toBeLessThanOrEqual(TICK_PASS_BUDGET_MS - 5 * SEC);
    const after = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!after.ok) throw new Error(after.error.kind);
    expect(after.value.eventsOfKind("card.finished")).toHaveLength(1);
    after.value.close();
    expect(tracker.cards.get("A-1")?.state.name).toBe("Done");
    expect(result.code).toBe(0);
  });
});
