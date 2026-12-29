/**
 * Real run of `devd poll` (the router entry point, a real store and config on disk) over 3
 * passes with a queued tracker move that fails: the third pass opens one blocker and the move
 * stays pending; a pass with no failure after the second resets the count.
 * Command: bun test test/unit/cli/poll-move-failure-blocker.test.ts
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { pendingMoves, queueMove } from "../../helpers/stage-moves.ts";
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
      machines: { hq: { slots: 4 } },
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
      projects: { p: { repo: "/r/a", connection: "c" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const tracker = new FakeTracker(STATES);
  tracker.put("A-7", "In Progress");
  tracker.failOps.add("setState");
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
  read((s) => queueMove(s, "c", "A-7", "in_review"));
  const poll = async () => {
    clock.advance(60_000);
    await main(["poll"], deps);
  };
  const blockers = () => read((s) => s.listBlockers().filter((b) => b.card === "A-7"));
  return { tracker, poll, read, blockers };
}

test("a queued move that fails on 3 polls opens one blocker at the third; the move stays pending", async () => {
  const w = world();
  await w.poll();
  await w.poll();
  expect(w.blockers()).toEqual([]);
  await w.poll();
  const [b, ...rest] = w.blockers();
  expect(rest).toEqual([]);
  expect(b?.cause).toBe("card-error.move");
  expect(b?.owner).toBe("tl:p");
  expect(w.read((s) => pendingMoves(s)).map((m) => m.card)).toEqual(["A-7"]);
  await w.poll();
  expect(w.blockers()).toHaveLength(1);
});

test("a poll in which the move does not fail starts the count again", async () => {
  const w = world();
  await w.poll();
  await w.poll();
  // The third poll meets the card with no failure: the move goes through.
  w.tracker.failOps.delete("setState");
  await w.poll();
  expect(w.read((s) => pendingMoves(s))).toEqual([]);
  // The same move fails again on two polls: the count started from none, so no blocker yet.
  w.tracker.failOps.add("setState");
  w.read((s) => queueMove(s, "c", "A-7", "in_progress"));
  await w.poll();
  await w.poll();
  expect(w.blockers()).toEqual([]);
  await w.poll();
  expect(w.blockers()).toHaveLength(1);
});
