/** A tick pass that cannot take the sessions lock again ends before its held-back time. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { acquireLock, type Lock } from "../../../src/core/locks.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { TICK_PASS_BUDGET_MS, TICK_STAGE_RESERVE_MS, TickCalls } from "../../../src/tick/calls.ts";
import type { StartUnits } from "../../../src/tick/start-unit.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const never = (): never => {
  throw new Error("never");
};

for (const running of [false, true]) {
  test(`a start whose ${running ? "unit runs on" : "command ends"} does not let the lock wait pass the held-back time`, async () => {
    const dir = tempDir();
    const clock = new FakeClock(Date.UTC(2026, 11, 27, 8));
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const config = Config.parse({
      connections: {},
      projects: { a: { repo: "/r/a" } },
      em: { timezone: "UTC" },
    });
    // A TL session that is gone and was restarted once: the rule starts a new one.
    const sid = "00000000-0000-4000-8000-0000000000a1";
    store.insertSession({
      session_id: sid,
      name: "tl:a",
      role: "tl",
      card_id: null,
      project: "a",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: dir,
      status: "gone",
      started_at: clock.now() - 60_000,
    });
    store.appendEvent("tick.act", { key: "tl-restart:a", session: sid });
    const lockDir = join(dir, "locks");
    // The TL cannot be resumed, so the restart rule starts a new one.
    const runner = new StubRunner();
    runner.resume = async () => err({ kind: "pane-failed", detail: "cannot resume" });
    const life: LifecycleDeps = {
      store,
      clock,
      runner,
      lockDir,
      rolesDir: join(dir, "roles"),
    };
    const empty: CommandResult = { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };
    const other: { lock: Lock | null } = { lock: null };
    const holdLock = async () => {
      const got = await acquireLock(join(lockDir, "spawn.lock"), { timeoutMs: 0 }, { clock });
      if (!got.ok) throw new Error("the test could not take the lock");
      other.lock = got.value;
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
      env: { HOME: dir, DEVD_HOME: dir },
      exe: ["devd"],
    };
    const deps: CliDeps = {
      clock,
      env: { HOME: dir, DEVD_HOME: dir },
      cwd: dir,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: never,
      reviewer: never,
      verifyResults: storedVerifyResults,
      runner: never,
      git: gitRunner,
      codeHost: never,
      readStdin: async () => "",
      tick: {
        seams: {
          scan: async () => empty,
          raiseCap: async () => empty,
          tell: async () => empty,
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
    const calls = new TickCalls(clock);
    calls.holdBack(TICK_STAGE_RESERVE_MS);
    const started = clock.now();
    const result = await tickPass(deps, config, life, main, calls);
    const elapsed = clock.now() - started;
    other.lock?.release();
    expect(result.kind).toBe("ran");
    // The wait for the lock stopped at the pass time less the held-back time, not at the pass time.
    expect(elapsed).toBeLessThanOrEqual(TICK_PASS_BUDGET_MS - TICK_STAGE_RESERVE_MS);
    expect(elapsed).toBeGreaterThan(0);
    const lost = store
      .eventsOfKind("tick.error")
      .filter((e) => String(e.data.error).includes("spawn.lock"));
    expect(other.lock).not.toBeNull();
    expect(lost.length).toBeGreaterThan(0);
  });
}
