import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { draftRecords } from "../../../src/core/card-criteria.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { SpecReviewRow } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fitFindings } from "../../../src/pmv/pmv.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
// Criterion 1 is [post-merge] and needs the network: the code check reports it.
const BAD =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: post-merge | tools: browser | assert: it works.\n";
const FIXED =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: covers: 1 a test.\n";

// Reviews each draft in turn in one repo; the model replies with `replies[n]`.
async function reviews(
  drafts: string[],
  replies: string[],
  printed: string[] = [],
): Promise<string[]> {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dir = checkoutDir();
  mkdirSync(join(dir, ".devd"));
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      pmv_environment: { name: "hq", installed: true },
    }),
  );
  let calls = 0;
  const reviewer = new FakeSpecReviewer(() => {
    const message = replies[calls] ?? "VERDICT: FAIL\n- [high] model";
    calls += 1;
    return ok({ message, usage: USAGE });
  });
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: (t: string) => {
      printed.push(t);
    },
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
  };
  for (const [i, text] of drafts.entries()) {
    const path = join(dir, `d${i}.md`);
    writeFileSync(path, text);
    await main(["review", "spec", "--card", "A-1", path], deps);
  }
  return reviewer.prompts;
}

const PLAIN = "FAIL: criterion 1 is tagged [post-merge] but needs network";
const OLD = PLAIN;

test("a checked finding of the earlier reply is not carried when the draft no longer has it", async () => {
  const [, second] = await reviews(
    [BAD, FIXED],
    ["VERDICT: FAIL\n- [high] model point", "VERDICT: FAIL\n- [high] other"],
  );
  // The first round's reply holds the checked finding; the second prompt must not carry it.
  expect(second).toContain("E1. model point");
  expect(second).toContain("E2. (cleared: the draft check no longer reports it)");
  expect(second).not.toContain(OLD);
});

test("a checked finding that still applies comes from the current draft check", async () => {
  const still = `${BAD}\n## Notes\n\nmore\n`;
  const [, second] = await reviews([BAD, still], ["VERDICT: FAIL\n- [high] model point"]);
  expect(second).toContain("E1. model point");
  expect(second).toContain(`E2. ${OLD}`);
});

test("a model finding with the same wording as a check is carried", async () => {
  const [, second] = await reviews(
    [FIXED, `${FIXED}\n## Notes\n\nmore\n`],
    ["VERDICT: FAIL\n- [high] FAIL: criterion 1 is wrong in a way no check computes"],
  );
  expect(second).toContain("E1. FAIL: criterion 1 is wrong in a way no check computes");
});

test("model findings are carried with their numbers", async () => {
  const [, second] = await reviews(
    [FIXED, `${FIXED}\n## Notes\n\nmore\n`],
    ["VERDICT: FAIL\n- [high] claim X is wrong\n- [low] wording"],
  );
  expect(second).toContain("Earlier findings:\nE1. claim X is wrong\nE2. wording\n\n");
});

test("the post-merge check still reports the old draft", () => {
  expect(fitFindings(draftRecords(BAD)).join("\n")).toContain(OLD);
});

test("a repeat reply keeps the severity of the model finding after a cleared check line", async () => {
  const msgs: string[] = [];
  const [, second] = await reviews(
    [BAD, FIXED],
    ["VERDICT: FAIL\n- [low] model point", "VERDICT: FAIL\n- [open E1] model point"],
    msgs,
  );
  expect(second).toContain("E1. model point");
  expect(msgs.at(-1)).toContain("- [open E1] [low] model point");
});

test("a marked check line of a review with no stored draft is cleared", async () => {
  const mod = await import("../../../src/cli/review-spec.ts");
  const row: SpecReviewRow = {
    card_id: "A-1",
    round: 1,
    verdict: "FAIL",
    reply: `VERDICT: FAIL\n- [high] model point\n- [high] ${PLAIN} (code check)`,
    draft_sha256: "0",
    draft: null,
    at: 0,
  };
  const p = mod.specPrompt(FIXED, row, null, [], false, [], () => []);
  expect(p).toContain("E1. model point");
  expect(p).not.toContain(OLD);
});

test("an unmarked finding with check-like wording is kept", async () => {
  const mod = await import("../../../src/cli/review-spec.ts");
  const row: SpecReviewRow = {
    card_id: "A-1",
    round: 1,
    verdict: "FAIL",
    reply: `VERDICT: FAIL\n- [high] ${PLAIN}`,
    draft_sha256: "0",
    draft: null,
    at: 0,
  };
  const p = mod.specPrompt(FIXED, row, null, [], false, [], () => []);
  expect(p).toContain(`E1. ${PLAIN}`);
});

test("a cleared check finding does not come back once the draft is fixed", async () => {
  const [, prompt] = await reviews([BAD, FIXED], ["VERDICT: FAIL\n- [high] model point"]);
  expect(prompt).toContain("Earlier findings:");
  expect(prompt).not.toContain("needs network");
  expect(prompt).toContain("(cleared: the draft check no longer reports it)");
});
