/** The real `devd tick` command stores a tick.run event that holds the devd version. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { VERSION } from "../../../src/core/version.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { runnerForPlatform } from "../../../src/sessions/macos/runner.ts";
import { trackerByKind } from "../../../src/trackers/file.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("devd tick stores a tick.run event with the version of the build", async () => {
  const dir = tempDir("devd-tick-version-");
  const clock = new FakeClock(1_800_000_000_000);
  const env = childEnv(dir, {});
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const home = join(dir, ".devd");
  mkdirSync(home, { recursive: true });
  const trackerFile = join(dir, "tracker.json");
  writeFileSync(
    trackerFile,
    JSON.stringify({
      id_prefix: "R",
      states: [
        { id: "s-back", name: "Backlog" },
        { id: "s-todo", name: "Todo" },
        { id: "s-prog", name: "In Progress" },
        { id: "s-review", name: "In Review" },
        { id: "s-done", name: "Done", type: "completed" },
      ],
      cards: [],
    }),
  );
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      projects: { p: { repo, connection: "c", teams: ["R"] } },
      machines: { hq: { slots: 4 } },
      claude_model: "m",
      connections: {
        c: {
          kind: "file",
          file: trackerFile,
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
    }),
  );
  const never = (): never => {
    throw new Error("never");
  };
  const deps: CliDeps = {
    clock,
    env,
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: trackerByKind(never, clock),
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: runnerForPlatform(process.platform),
    git: gitRunner,
    codeHost: never,
    readStdin: async () => "",
  };
  await main(["tick"], deps);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  try {
    const runs = opened.value.eventsOfKind("tick.run");
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) expect(run.data.version).toBe(VERSION);
  } finally {
    opened.value.close();
  }
});
