import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { SPEC_REPLY_SCHEMA } from "../../../src/cli/review-spec-slow.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const TITLE = "Raise the brand template upper bound to 200";
const BODY =
  "## Goal\nA brand may hold up to 200 templates.\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a limit test\nC2 | kind: unit | assert: a paging test\n";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const ASK_LINE = "Card title (the ask):";
const GUIDANCE = "Judge scope against the card title and not against the Goal.";

function reply(beyond: number[]) {
  return {
    verdict: "PASS",
    review_text: "VERDICT: PASS\nfine",
    untagged_slow_criteria: [],
    real_run_criteria: [1],
    long_wait_criteria: [],
    beyond_title_criteria: beyond,
  };
}

async function run(beyond: number[], stored: boolean) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "TEST_KEY",
          states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
        },
      },
      projects: { p: { repo: "/r/o/r", connection: "one" } },
    }),
  );
  const dir = checkoutDir();
  mkdirSync(join(dir, ".devd"));
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const file = join(dir, "spec.md");
  writeFileSync(file, BODY.replaceAll("\\[", "[").replaceAll("\\]", "]"));
  const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
  tracker.put("A-1", "Todo", TITLE, BODY);
  const { factory } = fakeFactory({ one: tracker });
  const reviewer = new FakeReviewer(() =>
    ok({ message: "VERDICT: PASS\nfine", usage: USAGE, structured: reply(beyond) }),
  );
  let out = "";
  let error = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, TEST_KEY: "test" },
    cwd: dir,
    out: (s) => {
      out += s;
    },
    err: (s) => {
      error += s;
    },
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no shipping");
    },
    readStdin: async () => "",
  };
  const args = stored
    ? ["review", "spec", "--card", "A-1", "--project", "p"]
    : ["review", "spec", "--card", "A-1", file];
  const code = await main(args, deps);
  const prompt = reviewer.prompts?.[0];
  if (prompt === undefined) throw new Error(`the reviewer was never called: ${out}${error}`);
  return { code, text: out + error, prompt };
}

const LINE = "criterion 2 proves more than the card title asks";

test("the schema has the field as an integer array and requires it", () => {
  expect(SPEC_REPLY_SCHEMA.properties.beyond_title_criteria).toEqual({
    type: "array",
    items: { type: "integer" },
  });
  expect(SPEC_REPLY_SCHEMA.required).toContain("beyond_title_criteria");
});

test("a listed criterion fails the review even when the reply says PASS", async () => {
  const r = await run([2], true);
  expect(r.code).toBe(1);
  expect(r.text).toContain(LINE);
});

test("a number the card does not have is ignored", async () => {
  const r = await run([9], true);
  expect(r.code).toBe(0);
  expect(r.text).not.toContain("proves more than the card title asks");
});

test("an empty array adds no finding", async () => {
  const r = await run([], true);
  expect(r.code).toBe(0);
  expect(r.text).not.toContain("proves more than the card title asks");
});

test("a stored card prompt holds the title line and the guidance", async () => {
  const r = await run([], true);
  expect(r.prompt).toContain(`${ASK_LINE} ${TITLE}`);
  expect(r.prompt).toContain("beyond_title_criteria");
  expect(r.prompt).toContain(GUIDANCE);
});

test("a file draft prompt has neither the title line nor the guidance", async () => {
  const r = await run([], false);
  expect(r.prompt).not.toContain(ASK_LINE);
  expect(r.prompt).not.toContain(GUIDANCE);
});

test("a file draft is never failed on the field", async () => {
  const r = await run([2], false);
  expect(r.code).toBe(0);
  expect(r.text).not.toContain("proves more than the card title asks");
});
