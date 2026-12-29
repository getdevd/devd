import { expect, test } from "bun:test";
import {
  SLOW_ASK,
  SPEC_REPLY_SCHEMA,
  specReviewVerdict,
} from "../../../src/cli/review-spec-slow.ts";
import type { SpecReviewRow } from "../../../src/core/store.ts";

const draft = "## Acceptance criteria\n\nC1 | kind: unit | assert: covers: 1 a test.\n";
const earlierRow: SpecReviewRow = {
  card_id: "MOX-1",
  round: 1,
  verdict: "FAIL",
  reply: "VERDICT: FAIL\n- [high] x",
  draft_sha256: "0",
  draft,
  at: 0,
};

// The base has no export of the prompt builder, so each test loads it and asserts first.
async function build(earlier?: SpecReviewRow): Promise<string> {
  const mod = await import("../../../src/cli/review-spec.ts").catch(() => null);
  expect(mod?.specPrompt).toBeDefined();
  if (mod?.specPrompt === undefined) throw new Error("specPrompt is not exported");
  return mod.specPrompt(draft, earlier, null, []);
}
const first = () => build();
const repeat = () => build(earlierRow);

test("a blocking finding needs the requirement, trigger, consequence and evidence", async () => {
  const p = await first();
  expect(p).toContain("agreed problem, scope and criteria; do not widen them");
  expect(p).toContain("agreed requirement or the concrete reliability defect");
  expect(p).toContain("a realistic trigger, the consequence and the evidence");
  expect(p).toContain("A rare but consequential risk stays high");
});

test("optional improvements are advisory and no criterion is invented", async () => {
  const p = await first();
  expect(p).toContain("every optional improvement as '- [low] '");
  expect(p).toContain("the engineer need not implement it to pass");
  expect(p).toContain("Do not invent an acceptance criterion");
  expect(p).toContain("do not require a check to be executable before the change it proves exists");
});

test("the prompt prefers reuse and the smallest sufficient generic fix", async () => {
  const p = await first();
  expect(p).toContain("reuse of existing behavior and the smallest sufficient generic fix");
  for (const word of ["abstraction", "option", "persistent state", "dependency", "special case"])
    expect(p).toContain(word);
});

test("a repeat review reconciles earlier findings, with no auto pass and no quota", async () => {
  const p = await repeat();
  expect(p).toContain("Check each earlier finding against this draft and any reasoned reply");
  expect(p).toContain(
    "do not repeat a resolved or dismissed finding unless this draft shows it came back or got worse",
  );
  expect(p).toContain(
    "Do not pass the card automatically and do not invent findings to fill a quota",
  );
  expect(p).toContain(
    "Weigh a reasoned objection of the engineer against the finding and the current evidence",
  );
  expect(p).toContain("keep it with the reason when the finding still holds");
});

test("the structured output contract and the safeguards are kept", async () => {
  const p = await first();
  expect(p).toContain(SLOW_ASK);
  expect(p).toContain("put the complete verdict and findings in 'review_text'");
  expect(p).toContain("Set 'untagged_slow_criteria' to a JSON array of integers ([] for none)");
  expect(p).toContain("List each criterion that has no [pre-merge] tag");
  expect(p).toContain("keep their declared phase and required evidence");
  expect(p).toContain("Reply 'VERDICT: PASS' or 'VERDICT: FAIL'");
  expect(p).toContain("'- [high] ', '- [medium] ' or '- [low] '");
  expect(p).toContain('Do not re-raise items under "Decided"');
  expect(p).toContain("do not require an executable check or waive any check");
  expect(p).toContain("except a forced edit of a schema literal or a budget line");
  expect(SPEC_REPLY_SCHEMA.required).toEqual([
    "verdict",
    "review_text",
    "untagged_slow_criteria",
    "real_run_criteria",
    "long_wait_criteria",
    "beyond_title_criteria",
  ]);
  expect(SPEC_REPLY_SCHEMA.additionalProperties).toBe(false);
  const wrong = {
    verdict: "PASS",
    review_text: "VERDICT: FAIL\n- [high] x",
    untagged_slow_criteria: [],
    real_run_criteria: [],
    long_wait_criteria: [],
  };
  expect(specReviewVerdict(wrong)).toBeNull();
});

// The MOX-2003 incident: an installed, scheduled observation was tagged [pre-merge].
// This card checks the prompt text only; the phase routing of src/pmv/pmv.ts belongs to MOX-2001.
test("the prompt keeps installed proof out of pre-merge and names the prerequisite", async () => {
  const p = await first();
  expect(p).toContain("proof that needs an installed release is not pre-merge proof");
  expect(p).toContain("keeps its finding");
  expect(p).toContain("keeps its [post-deploy] phase");
  expect(p).toContain(
    "report the exact finding and the prerequisite as a finding for the manager, not as a pass",
  );
  expect(p).toContain("do not pass the card because of it and do not suppress a new finding");
});
