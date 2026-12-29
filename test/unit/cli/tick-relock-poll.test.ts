/** The poll records no cancelled tick when the tick cannot take the sessions lock again. */
import { afterEach, expect, mock, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { acquireLock, type Lock } from "../../../src/core/locks.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { StartUnits } from "../../../src/tick/start-unit.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T = 100 * 24 * 60 * 60_000;
const SEC = 1000;

afterEach(() => {
  mock.restore();
});

const CONFIG: Config = {
  claude_model: "m",
  machines: {},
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

const flush = () => new Promise<void>((r) => setImmediate(r));

for (const running of [false, true]) {
  test(`a start whose ${running ? "unit runs on" : "command ends"} ends the tick in time, with no cancelled tick`, async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
    const dbPath = join(home, ".devd", "devd.db");
    const clock = new FakeClock(T);
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const seed = opened.value;
    // A TL that is gone and was restarted once: the tick starts a new one.
    const sid = "00000000-0000-4000-8000-0000000000a1";
    seed.insertSession({
      session_id: sid,
      name: "tl:p1",
      role: "tl",
      card_id: null,
      project: "p1",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: tempDir(),
      status: "gone",
      started_at: T - 60 * SEC,
    });
    seed.appendEvent("tick.act", { key: "tl-restart:p1", session: sid });
    seed.close();
    const runner = new StubRunner();
    runner.resume = async () => err({ kind: "pane-failed", detail: "cannot resume" });
    const tracker = new FakeTracker([
      { id: "s-todo", name: "Todo" },
      { id: "s-done", name: "Done" },
    ]);
    const { factory } = fakeFactory({ c1: tracker });
    const held: { lock: Lock | null } = { lock: null };
    const holdLock = async () => {
      const got = await acquireLock(
        join(home, ".devd", "locks", "spawn.lock"),
        { timeoutMs: 0 },
        { clock },
      );
      if (!got.ok) throw new Error("the test could not take the lock");
      held.lock = got.value;
    };
    const startUnits: StartUnits = {
      units: {
        platform: "linux",
        launch: () => {
          void holdLock();
          return true;
        },
        active: () => "live",
      },
      env: { HOME: home, DEVD_HOME: home },
      exe: ["devd"],
    };
    const deps: CliDeps = {
      clock,
      env: { HOME: home, KEY_C1: "k" },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: (c) => (c === "claude" ? "/bin/claude" : null),
      probe: fakeProbe(),
      tracker: factory,
      reviewer: () => {
        throw new Error("a poll never reaches a reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("a poll never ships");
      },
      readStdin: async () => "",
      tick: {
        seams: {
          scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
          raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          // Another `devd sessions` run takes the lock while the start runs, and keeps it.
          spawn: async () => {
            await holdLock();
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          // A start unit that stays live to the end of the pass.
          ...(running ? { startUnits } : {}),
        },
      },
    };
    const done: { code?: number } = {};
    const run = main(["poll"], deps).then((c) => {
      done.code = c;
    });
    for (let i = 0; i < 80 && done.code === undefined; i++) {
      await flush();
      await flush();
      if (done.code !== undefined) break;
      clock.advance(5 * SEC);
    }
    await run;
    held.lock?.release();
    const reopened = Store.open(dbPath, new FakeClock(T));
    if (!reopened.ok) throw new Error(reopened.error.kind);
    const store = reopened.value;
    const deferred = store
      .eventsOfKind("poll.deferred")
      .map((e) => z.object({ stage: z.string() }).parse(e.data).stage);
    const lost = store
      .eventsOfKind("tick.error")
      .filter((e) => String(e.data.error).includes("spawn.lock"));
    store.close();
    expect(held.lock).not.toBeNull();
    expect(lost.length).toBeGreaterThan(0);
    expect(deferred).not.toContain("tick");
  });
}
