import { expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { TICK_STAGE_RESERVE_MS, TickCalls } from "../../../src/tick/calls.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const never = (): never => {
  throw new Error("never");
};

/** A tick pass whose project step spends the whole rows share; then the retro steps run. */
test("the retro pass runs after earlier steps used the rows share and starts no legacy solver", async () => {
  const dir = tempDir();
  const clock = new FakeClock(Date.UTC(2026, 11, 11, 12));
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const config = Config.parse({
    connections: {},
    projects: { a: { repo: "/r/a" } },
    em: { timezone: "UTC" },
    retro: { enabled: true, hour: 0 },
    models: { retro: "claude-opus-5-5" },
  });
  store.appendEvent("retro.problem", {
    period: "2026-12-11",
    measure: "m",
    name: "a measure",
    value: 9,
    threshold: 1,
    direction: "upper",
    end: "2026-12-11",
    evidence: [],
  });
  const spawned: (readonly string[])[] = [];
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new StubRunner(),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const empty: CommandResult = { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };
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
        scan: async () => {
          // The project step takes 140 s: the rows share is spent and 10 s of the pass is left.
          clock.advance(140_000);
          return empty;
        },
        raiseCap: async () => empty,
        spawn: async (argv) => {
          spawned.push(argv);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        tell: async () => empty,
      },
    },
  };
  // As `devd poll` runs the pass: it holds back time for the stages after the tick.
  const calls = new TickCalls(clock);
  calls.holdBack(TICK_STAGE_RESERVE_MS);
  const result = await tickPass(deps, config, life, main, calls);
  expect(result.kind).toBe("ran");
  const failed = store.eventsOfKind("retro.start-failed").map((e) => e.data.why);
  expect(failed).toEqual([]);
  // The legacy solver is no longer scheduled by the tick: no solver session starts.
  expect(spawned).toEqual([]);
  // Only a retro step that ran can queue the period for the slow loop.
  expect(store.eventsOfKind("retro.solve-queued").map((e) => e.data.period)).toEqual([
    "2026-12-11",
  ]);
});
