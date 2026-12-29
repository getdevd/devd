/** The origin check skips a Done card, whose text is frozen, and still refuses a Backlog card. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeNameGit } from "../../helpers/fake-name-git.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const PASS = {
  verdict: "PASS",
  review_text: "VERDICT: PASS\nfine",
  untagged_slow_criteria: [],
  real_run_criteria: [],
  long_wait_criteria: [],
};

const TEXT =
  "# card\n\n## Where the code is\n\n`src/pause.ts` (`slow`, `gone.event`)\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n\n## No real run\n\nThe test double of the reviewer is the closest feasible check.\n";

async function review(state: string) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_KEY",
          states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
        },
      },
      projects: { p: { repo: "/w/a", connection: "one" } },
    }),
  );
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", state, "the card", TEXT);
  const { factory } = fakeFactory({ one: fake });
  const reviewer = new FakeReviewer(() =>
    ok({ message: "VERDICT: PASS\nfine", usage: USAGE, structured: PASS }),
  );
  const clock = new FakeClock(1_000_000);
  let err = "";
  let out = "";
  const files = {
    "src/pause.ts": "export const x = 1;\n",
    "src/other.ts": "slow gone.event\n",
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home, DEVD_TEST_KEY: "k" },
    cwd: "/w/a",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: () => async (req) => {
      const stdout = fakeNameGit(files)(req.args);
      return ok({ exitCode: stdout === null ? 128 : 0, stdout: stdout ?? "", stderr: "" });
    },
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const status = await main(["review", "spec", "--card", "A-1", "--project", "p"], deps);
  const s = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!s.ok) throw new Error("store");
  const blockers = s.value.listBlockers({ card: "w_A-1" });
  s.value.close();
  return { status, err, out, blockers, reviews: reviewer.prompts.length };
}

test("a Done card with a value its cited file lacks passes the origin check and opens no blocker", async () => {
  const r = await review("Done");
  expect([r.status, r.err, r.blockers.length, r.reviews]).toEqual([0, "", 0, 1]);
});

test("a Backlog card with the same text is refused and opens one blocker", async () => {
  const r = await review("Backlog");
  expect(r.status).toBe(1);
  expect(r.err).toContain("gone.event");
  expect(r.blockers).toHaveLength(1);
  expect(r.blockers[0]?.cause).toBe("spec-review.origin");
});
