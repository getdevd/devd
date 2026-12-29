import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { criterionRecord } from "../../helpers/criteria.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

const RULE_6 =
  'A criterion "no other existing test file is edited" must add "except a forced edit of a schema literal or a budget line", and a criterion without that exception is a spec finding.';
const BARE = "no other existing test file is edited";
const EXCEPTION = "except a forced edit of a schema literal or a budget line";
const FINDING = "- [high] the criterion lacks the forced-edit exception";

const draftWith = (criterion: string) =>
  `## Goal\n\ng\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n${criterionRecord(2, criterion)}\n`;

/** The text before the fenced draft, and the draft inside the fence. */
function splitPrompt(prompt: string): { header: string; fenced: string } {
  const m = /\n\n(`{3,})\n([\s\S]*?)\1(?:\n|$)/.exec(prompt);
  return { header: m === null ? "" : prompt.slice(0, m.index), fenced: m?.[2] ?? "" };
}

/** Runs the review of `draft`; the fake reviewer applies rule 6 to the prompt it receives. */
async function review(draft: string, stripRule = false) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dir = checkoutDir();
  const path = join(dir, "spec.md");
  writeFileSync(path, draft);
  const reviewer = new FakeSpecReviewer((prompt) => {
    const { header, fenced } = splitPrompt(prompt);
    expect(fenced).toBe(draft);
    const seen = stripRule ? header.replace(RULE_6, "") : header;
    const flagged = seen.includes(RULE_6) && fenced.includes(BARE) && !fenced.includes(EXCEPTION);
    return ok({
      message: flagged ? `VERDICT: FAIL\n${FINDING}\n` : "VERDICT: PASS\nfine\n",
      usage: USAGE,
    });
  });
  let out = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("this test never reads a tracker");
    },
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("this test never starts a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("this test never ships");
    },
    readStdin: async () => "",
  };
  const code = await main(["review", "spec", path, "--card", "A-1"], deps);
  return { code, out, prompts: reviewer.prompts };
}

test("a bare no-other-test-edit criterion fails the review with the finding", async () => {
  const r = await review(draftWith(`${BARE}.`));
  expect(r.prompts).toHaveLength(1);
  expect(r.code).toBe(1);
  expect(r.out).toContain(FINDING);
});

test("a criterion with the forced-edit exception passes the review", async () => {
  const r = await review(draftWith(`${BARE}, ${EXCEPTION}.`));
  expect(r.prompts).toHaveLength(1);
  expect(r.code).toBe(0);
});

test("without the rule 6 sentence in the header, the bare criterion passes", async () => {
  const r = await review(draftWith(`${BARE}.`), true);
  expect(r.code).toBe(0);
});
