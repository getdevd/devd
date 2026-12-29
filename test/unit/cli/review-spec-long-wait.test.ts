import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import {
  LONG_WAIT_ASK,
  LONG_WAIT_FIELD,
  longWaitField,
  SPEC_REPLY_SCHEMA,
  specReviewError,
  specReviewText,
  specReviewVerdict,
  withLongWaitFindings,
} from "../../../src/cli/review-spec-slow.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { criterionRecord } from "../../helpers/criteria.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const card = (...criteria: string[]) =>
  `# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\n${criteria.map((c, i) => criterionRecord(i + 1, c)).join("\n")}\n`;
const reply = (long: unknown, rest: Record<string, unknown> = {}) => ({
  verdict: "PASS",
  review_text: "VERDICT: PASS\nfine",
  untagged_slow_criteria: [],
  real_run_criteria: [1],
  [LONG_WAIT_FIELD]: long,
  ...rest,
});
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

test("the schema requires the field as an array of integers, and a reply without it is invalid", () => {
  expect(SPEC_REPLY_SCHEMA.properties.long_wait_criteria).toEqual({
    type: "array",
    items: { type: "integer" },
  });
  expect(SPEC_REPLY_SCHEMA.required).toContain(LONG_WAIT_FIELD);
  const { [LONG_WAIT_FIELD]: _, ...without } = reply([]);
  expect(specReviewError(without)).toContain(LONG_WAIT_FIELD);
  expect(specReviewText(without)).toBeNull();
  expect(specReviewVerdict(without)).toBeNull();
  expect(specReviewText(reply([]))).toBe("VERDICT: PASS\nfine");
});

test("a listed criterion that the card has becomes one FAIL finding from code", () => {
  const text = card("[unit] a", "[post-deploy] b", "[unit] c");
  const out = withLongWaitFindings("VERDICT: PASS\nfine", reply([2]), text);
  expect(out.startsWith("VERDICT: FAIL")).toBe(true);
  const found = out.split("\n").filter((l) => l.includes("needs a wait of more than 2 hours"));
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("criterion 2 ");
  expect(found[0]?.endsWith("(code check)")).toBe(true);
});

test("an empty list, an unknown number and a field of the wrong type add nothing", () => {
  const text = card("[unit] a", "[unit] b");
  const msg = "VERDICT: PASS\nfine";
  expect(withLongWaitFindings(msg, reply([]), text)).toBe(msg);
  expect(withLongWaitFindings(msg, reply([7]), text)).toBe(msg);
  expect(longWaitField(reply(["2"]), text)).toEqual([]);
  expect(longWaitField(undefined, text)).toEqual([]);
  expect(longWaitField(reply([2, 2, 1]), text)).toEqual([1, 2]);
});

test("the prompt text names the field and the limit", () => {
  expect(LONG_WAIT_ASK).toContain(LONG_WAIT_FIELD);
  expect(LONG_WAIT_ASK).toContain("2 hours");
});

async function spec(structured: unknown) {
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
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const file = join(dir, "spec.md");
  writeFileSync(file, card("[unit] a"));
  const reviewer = new FakeReviewer(() =>
    ok({ message: "VERDICT: PASS\nfine", usage: USAGE, structured }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let prompt = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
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
  const code = await main(["review", "spec", "--card", "A-1", file], deps);
  prompt = reviewer.prompts?.[0] ?? "";
  const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!store.ok) throw new Error("store failed to open");
  const rows = store.value.specReviewsForCard("A-1");
  store.value.close();
  return { code, rows, prompt };
}

test("devd review spec stores FAIL with the finding when the reviewer lists a long wait", async () => {
  const control = await spec(reply([]));
  expect(control.code).toBe(0);
  expect(control.rows[0]?.verdict).toBe("PASS");
  expect(control.prompt).toContain(LONG_WAIT_ASK);
  const r = await spec(reply([1]));
  expect(r.code).not.toBe(0);
  expect(r.rows[0]?.verdict).toBe("FAIL");
  expect(r.rows[0]?.reply).toContain("criterion 1 needs a wait of more than 2 hours");
});
