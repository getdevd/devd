/**
 * Real run of `devd poll` (the router entry point, a real store and config on disk, a clock the
 * test moves): 50 polls within one minute open no stall blocker; after the clock moves 61
 * minutes, the next poll opens exactly one, for the In Progress card with no session progress and
 * none for the Todo card that waits by design. The counts go to /tmp/stall-minutes-real-run.txt.
 * Command: bun test test/integration/cli/stall-minutes.test.ts
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, "linear.key"), "key\n");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      linear: { key_file: join(home, "linear.key") },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r/a", connection: "c", tracker_project: "proj-p" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const tracker = new FakeTracker(STATES);
  tracker.put("A-7", "In Progress", "seven", "", { projectName: "proj-p", projectId: "proj-p" });
  tracker.put("A-8", "Todo", "eight", "", { projectName: "proj-p", projectId: "proj-p" });
  const { factory } = fakeFactory({ c: tracker });
  const never = async () => {
    throw new Error("no worker");
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key", DEVD_TEST_POLL_LOCK: "off" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      groom: {
        review: never,
        classify: never,
        write: async () => ({ ok: false, reason: "off" }),
        readFile: async () => null,
      },
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        worker: { live: never, stopUnit: never },
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    },
  };
  const path = join(home, ".devd", "devd.db");
  const read = <T>(f: (s: Store) => T): T => {
    const o = Store.open(path, clock);
    if (!o.ok) throw new Error(o.error.kind);
    try {
      return f(o.value);
    } finally {
      o.value.close();
    }
  };
  const advance = (ms: number) => clock.advance(ms);
  const poll = async () => {
    await main(["poll"], deps);
  };
  const stalls = () => read((s) => s.listBlockers().filter((b) => b.cause === "stall"));
  return { advance, poll, stalls };
}

test("50 polls in one minute open no stall blocker; the first poll after 61 minutes opens one", async () => {
  const w = world();
  for (let i = 0; i < 50; i++) {
    w.advance(1000);
    await w.poll();
  }
  const within = w.stalls().length;
  w.advance(61 * 60_000);
  await w.poll();
  const after = w.stalls();
  await w.poll();
  const later = w.stalls().length;
  writeFileSync(
    join(sep, "tmp", "stall-minutes-real-run.txt"),
    `stall blockers after 50 polls in one minute: ${within}\n` +
      `stall blockers after 61 minutes and one poll: ${after.length} (${after.map((b) => b.card).join(",")})\n` +
      `stall blockers after one more poll: ${later}\n`,
  );
  expect(within).toBe(0);
  expect(after.map((b) => b.card)).toEqual(["A-7"]);
  expect(later).toBe(1);
});
