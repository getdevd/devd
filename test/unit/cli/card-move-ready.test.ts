import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-ready", name: "Ready" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
  { id: "s-cancel", name: "Cancelled" },
];
const PLAIN = "## Goal\n\ng\n\n## Acceptance criteria\n\n1. It works.\n2. A test covers it.\n";
const NONE = "## Goal\n\ng\n";

function setup() {
  const home = tempDir("devd-move-ready-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "KEY_ONE",
          states: {
            ready: "Ready",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { P: { repo: "/p", connection: "one" } },
    }),
  );
  const tracker = new FakeTracker(STATES);
  const { factory } = fakeFactory({ one: tracker });
  const runner = new StubRunner();
  async function cli(argv: readonly string[]) {
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home, KEY_ONE: "k1" },
      cwd: home,
      out: () => {},
      err: (t) => {
        err += t;
      },
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      preflightFailures: async () => [],
      tracker: factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), err };
  }
  return { tracker, cli };
}

describe("devd card move ready", () => {
  for (const stage of ["ready", "todo"]) {
    test(`moves plain, empty and blocked cards with ${stage}`, async () => {
      const t = setup();
      t.tracker.put("A-1", "Backlog", "Plain", PLAIN);
      t.tracker.put("A-2", "Backlog", "Empty", NONE);
      t.tracker.put("A-3", "Backlog", "Blocked", PLAIN);
      t.tracker.put("A-4", "In Progress", "Open blocker");
      t.tracker.links.push({ blocker: "A-4", blocked: "A-3" });
      for (const id of ["A-1", "A-2", "A-3"]) {
        const res = await t.cli(["card", "move", id, stage, "--project", "P"]);
        expect(res.err).toBe("");
        expect(res.code).toBe(0);
        expect(t.tracker.cards.get(id)?.state.name).toBe("Ready");
      }
    });
  }
});
