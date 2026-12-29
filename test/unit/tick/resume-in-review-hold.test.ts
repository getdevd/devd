/** The tick resumes a gone Engineer whose stated wait is over, with its card In Review or In Progress. */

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

/** A gone Engineer of card B-1 that the tick never resumed; the card has `state`. */
async function run(state: string) {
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
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const s = opened.value;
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
  // The Engineer waits one minute and exits: a stop that the tick resumes when the minute is over.
  s.setWait(ID, "waiting for the build", 1);
  s.recordSessionExit(ID, null);
  clock.advance(60_000);
  s.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("B-1"),
    title: "t",
    state_id: "s",
    state_name: state,
    url: "",
    refreshed_at: clock.now(),
  });
  seedSpecState(s, "B-1", "PASS", "", "card B-1");
  s.close();
  const runner = new StubRunner();
  const tracker = new FakeTracker(STATES);
  tracker.put("B-1", state);
  const { factory } = fakeFactory({ c: tracker });
  const reply = { exitCode: 0, stdout: "", stderr: "" };
  const rows = [
    {
      project: "reads",
      card_id: "B-1",
      machine: "hq",
      attention: "gone",
      unread_count: 0,
      exit_reason: null,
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
  for (let i = 0; i < 3; i++) {
    await main(["tick"], deps);
    clock.advance(120_000);
  }
  const again = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!again.ok) throw new Error(again.error.kind);
  const autoResumes = again.value.eventsOfKind("session.auto-resume").length;
  const held = again.value.eventsOfKind("tick.resume-held").map((e) => e.data.why);
  again.value.close();
  return { resumes: runner.resumes, autoResumes, held };
}

test("a gone Engineer whose stated wait is over is resumed once with its card In Review", async () => {
  const r = await run("In Review");
  expect(r.resumes).toHaveLength(1);
  expect(r.held).toEqual([]);
});

test("a gone Engineer whose card is In Progress is resumed", async () => {
  const r = await run("In Progress");
  expect(r.resumes).toHaveLength(1);
  expect(r.autoResumes).toBe(1);
  expect(r.held).toEqual([]);
});
