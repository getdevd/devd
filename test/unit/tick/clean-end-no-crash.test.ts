/** A resumed session that ends in its first turn with a background command running is not resumed again. */

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const ID = "00000000-0000-4000-8000-000000000101";
const STATES = [
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** A gone Engineer that the tick resumed (cause message) at RESUMED and that exited at EXITED. */
function world(reason: "ended" | null) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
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
      projects: { reads: { repo: "/r/a", connection: "c" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  const runner = new StubRunner();
  db((s) => {
    s.insertSession({
      session_id: ID,
      name: "eng:B-1",
      role: "engineer",
      card_id: "B-1",
      project: "reads",
      machine: "hq",
      runtime: "fake",
      handle: ID,
      cwd: home,
      status: "running",
      started_at: 1_000,
    });
    s.recordSessionExit(ID, null);
    clock.advance(60_000);
    s.markSessionResumed(ID);
    s.recordAutoResume(ID, "crash");
    clock.advance(60_000);
    s.recordSessionExit(ID, reason);
    clock.advance(60_000);
    s.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("B-1"),
      title: "t",
      state_id: "s-progress",
      state_name: "In Progress",
      url: "",
      refreshed_at: clock.now(),
    });
    seedSpecState(s, "B-1", "PASS", "", "card B-1");
  });
  const tracker = new FakeTracker(STATES);
  tracker.put("B-1", "In Progress");
  const { factory } = fakeFactory({ c: tracker });
  const reply = { exitCode: 0, stdout: "", stderr: "" };
  const rows = [
    {
      project: "reads",
      card_id: "B-1",
      machine: "hq",
      attention: "gone",
      unread_count: 0,
      exit_reason: reason,
      blocked_reason: null,
    },
  ];
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows }), stderr: "" }),
        raiseCap: async () => reply,
        spawn: async () => reply,
        worker: {
          live: async () => {
            throw new Error("no worker");
          },
          stopUnit: async () => {
            throw new Error("no worker");
          },
        },
        tell: async () => reply,
      },
    },
  };
  return {
    runner,
    flags: () => db((s) => s.eventsOfKind("tick.flag").map((e) => e.data.text)),
    pass: async () => {
      await main(["tick"], deps);
      clock.advance(120_000);
    },
  };
}

test("a gone Engineer with ended and a young crash resume is not resumed and not flagged", async () => {
  const built: ReturnType<typeof world>[] = [];
  expect(() => built.push(world("ended"))).not.toThrow();
  const w = built[0];
  expect(w).toBeDefined();
  await w?.pass();
  await w?.pass();
  expect(w?.runner.resumes).toEqual([]);
  expect(w?.flags()).toEqual([]);
});

test("a gone Engineer with a null reason and a young crash resume is flagged, not resumed", async () => {
  const w = world(null);
  await w.pass();
  expect(w.runner.resumes).toEqual([]);
  expect(w.flags()).toEqual(["B-1 ended again after a resume (the process ended)"]);
});
