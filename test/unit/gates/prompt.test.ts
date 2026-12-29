import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { PriorFinding } from "../../../src/gates/review/lineage.ts";
import { buildPrompt, TEST_CHECKLIST } from "../../../src/gates/review/prompt.ts";

const INPUT = {
  card: { id: "A-1", title: "Greet the user", description: "Say hello." },
  change: {
    baseCommit: "b".repeat(40),
    headCommit: "h".repeat(40),
    headTree: "t".repeat(40),
    diff: "+export const greet = 1;\n",
    files: [{ path: "test/greet.test.ts", text: "test('greets', () => {});\n" }],
    omitted: [],
  },
  verify: null,
  round: 1,
  checkingFixes: false,
  criteria: [],
  decided: [],
  prior: [],
};

const ACCEPTED_RULE =
  "If the card has a section headed `## Decided` (or `## Accepted`), each entry there is a decision with its scope, topic and reason. Do not raise it, even in other words, and do not raise a defect that follows only from it, unless you can state a concrete failing case that the decision does not cover; then list the finding with `decided_ref` and put that case in `evidence`. Disputing the decision itself is not a failing case.";
const SCOPE_RULE =
  "Apply the checklist only to test code that the diff adds or changes: lines marked added in the diff, and a test or helper whose behaviour the diff changes. Old test lines that the diff does not touch are not findings, unless the diff makes the problem worse (a new caller of an unsafe helper, for example).";

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

function inputOf(prompt: string) {
  const m = /## Review input\n\n(`{3,})\n([\s\S]*?)\n\1/.exec(prompt);
  expect(m).not.toBeNull();
  return JSON.parse(m?.[2] ?? "null");
}

describe("the review prompt's accepted points rule", () => {
  test("the rule sits once in the rules before the card, and the card text is given once, verbatim", () => {
    const description = "Say hello.\n\n## Accepted\n- Greets in English only: no locale work yet.";
    const prompt = buildPrompt({ ...INPUT, card: { ...INPUT.card, description } });
    expect(count(prompt, ACCEPTED_RULE)).toBe(1);
    const at = prompt.indexOf(ACCEPTED_RULE);
    expect(at).toBeGreaterThan(prompt.indexOf("Rules:"));
    expect(at).toBeLessThan(prompt.indexOf("Test checklist."));
    expect(at).toBeLessThan(prompt.indexOf("## Review input"));
    expect(count(prompt, "Greets in English only")).toBe(1);
    expect(inputOf(prompt).goal).toEqual({ card: "A-1", title: "Greet the user", description });
  });
});

describe("the review prompt's test scope", () => {
  test("the scope rule sits once and all checklist items stay in order", () => {
    const prompt = buildPrompt({
      ...INPUT,
      change: { ...INPUT.change, diff: "@@ -1,2 +1,3 @@\n old\n+added\n old2\n" },
    });
    expect(count(prompt, SCOPE_RULE)).toBe(1);
    expect(prompt).not.toContain("Check every test, test helper and test fixture in the change");
    let from = 0;
    TEST_CHECKLIST.forEach((item, i) => {
      const at = prompt.indexOf(`\n${i + 1}. ${item}`, from);
      expect(at).toBeGreaterThanOrEqual(from);
      from = at;
    });
  });
});

describe("the review prompt's test checklist", () => {
  test("every review gets the fixed checklist, numbered, before the card", () => {
    const prompt = buildPrompt(INPUT);
    const at = prompt.indexOf("Test checklist.");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(prompt.indexOf("## Review input"));
    expect(prompt).toContain("a test that matches one is a major finding");
    TEST_CHECKLIST.forEach((item, i) => {
      expect(prompt).toContain(`\n${i + 1}. ${item}`);
    });
  });

  test("the checklist names each flaky and weak class, written out", () => {
    // Written out here, not read from the prompt module: a dropped class fails this test.
    const classes = [
      "fake clock",
      "Heavy work",
      "spins without yielding",
      "time budget",
      "inherited PATH or HOME",
      "elapsed wall time",
      "exited process id",
      "computed by the code under test",
      "negative case",
      "failed observation",
      "compile-time guarantee",
      "text-pattern scan",
      "report wording",
      "would still pass",
      "disproportionate fixture",
    ];
    for (const c of classes)
      expect(TEST_CHECKLIST.filter((item) => item.includes(c))).toHaveLength(1);
    expect(TEST_CHECKLIST).toHaveLength(classes.length);
  });
});

describe("the review prompt's scope rules", () => {
  const SERVES_RULE =
    "For every substantive edit inside every changed hunk, find the acceptance criterion or its verification that the edit serves. An edit that serves none is a `major` finding, with a `problem` that names the file, the line and the edit, even when other edits in the same hunk are needed. Test code that is needed to prove a criterion counts as serving it.";
  const ASKS_RULE =
    "Review the code against the card's goal only. Do not raise anything the card does not ask for.";

  test("the serves-a-criterion rule sits once in the rules, before the card", () => {
    const prompt = buildPrompt(INPUT);
    expect(count(prompt, SERVES_RULE)).toBe(1);
    const at = prompt.indexOf(SERVES_RULE);
    expect(at).toBeGreaterThan(prompt.indexOf("Rules:"));
    expect(at).toBeLessThan(prompt.indexOf("Test checklist."));
    expect(at).toBeLessThan(prompt.indexOf("## Review input"));
  });

  test("the rule that the card's goal bounds the review is still present", () => {
    expect(count(buildPrompt(INPUT), ASKS_RULE)).toBe(1);
  });
});

describe("the review input", () => {
  const f = (id: string, over: object = {}): PriorFinding => ({
    waiver: null,
    reply: null,
    id,
    severity: "major",
    file: "a.ts",
    line: 1,
    also: [{ file: "b.ts", line: 5 }],
    problem: `p${id}`,
    fix: "f",
    criterion_ref: null,
    decided_ref: null,
    prior_ref: null,
    caused_by_fix: false,
    unrequested_edit: false,
    evidence: null,
    status: "open",
    first_round: 1,
    rounds: [1],
    row_id: 1,
    disposition: "blocking",
    first_places: [{ file: "a.ts", line: 1 }],
    widened_count: 0,
    ...over,
  });
  const description =
    "Goal\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: one\nC2 | kind: pre-merge | assert: two\n";

  test("round 3 holds the keys in order, the whole history and every place", () => {
    const criteria = [{ id: "C1", text: "one" }];
    const decided = [{ id: "D1", scope: "any", topic: "t", reason: "r" }];
    const prior = [f("F1", { status: "withdrawn" }), f("F2"), f("F3", { rounds: [2, 3] })];
    const prompt = buildPrompt({
      ...INPUT,
      card: { ...INPUT.card, description },
      round: 3,
      checkingFixes: true,
      criteria,
      decided,
      prior,
    });
    expect(count(prompt, "## Review input")).toBe(1);
    const input = inputOf(prompt);
    expect(Object.keys(input)).toEqual([
      "round",
      "delta_review",
      "delta_base",
      "checking_fixes",
      "goal",
      "criteria",
      "decided",
      "prior_findings",
    ]);
    expect(input.round).toBe(3);
    expect(input.criteria).toEqual(criteria);
    expect(input.decided).toEqual(decided);
    expect(input.prior_findings.map((x: { id: string }) => x.id)).toEqual(["F1", "F2", "F3"]);
    expect(input.prior_findings[0].also).toEqual([{ file: "b.ts", line: 5 }]);
    expect(Object.keys(input.prior_findings[0])).toEqual([
      "id",
      "severity",
      "file",
      "line",
      "also",
      "problem",
      "fix",
      "status",
      "first_round",
      "rounds",
      "waiver",
      "reply",
      "arbiter",
    ]);
    expect(input.prior_findings[0].arbiter).toBeNull();
    expect(count(prompt, "Goal\n\n## Acceptance")).toBe(0);
  });

  test("the answer says a waived finding is settled by the lead", () => {
    expect(buildPrompt(INPUT)).toContain("status `waived` is settled by the lead");
  });

  test("checking_fixes follows the flag", () => {
    expect(inputOf(buildPrompt(INPUT)).checking_fixes).toBe(false);
    expect(inputOf(buildPrompt({ ...INPUT, checkingFixes: true })).checking_fixes).toBe(true);
  });

  test("the two replacement rules are in the rules", () => {
    const prompt = buildPrompt(INPUT);
    expect(prompt).toContain(
      "- `prior_findings` lists every earlier finding with its status. For one still open, list it again with `prior_ref`, or leave it out if it is fixed.",
    );
    expect(prompt).toContain(
      "- When `checking_fixes` is true, raise a new finding only for a defect that the fix itself introduced.",
    );
    expect(prompt).not.toContain("A re-review lists the previous findings");
  });
});

describe("the review prompt's tool rule", () => {
  test("asks for findings only, prohibits tool calls, and keeps the answer format", () => {
    const prompt = buildPrompt(INPUT);
    expect(prompt).toContain("Return review findings only. Make no tool calls");
    expect(prompt).toContain("Answer with one JSON object and nothing else:");
    expect(prompt).not.toContain("enforce");
  });
});

describe("the review prompt's calibration rules", () => {
  const RULES_TEXT = (prompt: string) =>
    prompt.slice(prompt.indexOf("Rules:"), prompt.indexOf("Test checklist."));
  const stated = [
    "Every `blocker` and every `major` finding, including one from the test checklist, states the agreed requirement or the concrete defect it breaks, a realistic trigger, the user impact",
    "A finding without these is advice, not a `blocker` or a `major` finding.",
    "Optional cleanup, style preferences, theoretical concerns and unrelated improvements are advice.",
    "A change that passes the tests but would fail on another valid input that the card covers, or that branches on a test or fixture value, is a `blocker`; put such an input in `evidence`.",
    "When the card names a failure, a change that hides it (a guard, catch or default where it shows) while its cause stays in the code is a `blocker`; name the cause.",
    "A new option, setting, abstraction, persistent state, dependency or special case that a smaller change at the cause would make unneeded is a `major` finding; name that smaller change in `fix`.",
    "In your own `fix`, never ask for such an addition when a simpler change works.",
    "because it is rare or depends on a particular input or state",
    "Do not make warning or noisy output a blocker unless you show its impact.",
    "Do not rubber-stamp",
    "There is no finding quota",
    "Do not suppress an actual defect",
    "Do not repeat a finding that is resolved, or that a reasoned reply answers on the merits",
    "If the defect still holds despite the reply, list it again.",
    "A newly found substantive defect may be raised with concrete evidence.",
  ];

  test("the initial and the follow-up prompt each state every rule once, in the rules", () => {
    for (const checkingFixes of [false, true]) {
      const prompt = buildPrompt({ ...INPUT, round: checkingFixes ? 2 : 1, checkingFixes });
      for (const part of stated) {
        expect(count(prompt, part)).toBe(1);
        expect(RULES_TEXT(prompt)).toContain(part);
      }
    }
  });

  test("the verdict, severity, scope and evidence contracts stay", () => {
    const prompt = buildPrompt({ ...INPUT, checkingFixes: true });
    expect(prompt).toContain('"severity": "blocker" | "major" | "minor"');
    expect(prompt).toContain("Set `evidence` only to a concrete failing case, else null.");
    expect(prompt).toContain("The verdict is computed from the findings");
    expect(prompt).toContain(
      "raise a new finding only for a defect that the fix itself introduced",
    );
    expect(prompt).toContain("Review the code against the card's goal only.");
    expect(prompt).toContain("An edit that serves none is a `major` finding");
    expect(prompt).not.toContain("give it the `minor` severity");
    expect(prompt).not.toContain("Prefer the smallest sufficient fix");
  });
});

describe("the review prompt's test checklist calibration", () => {
  const TESTS_TEXT = (prompt: string) => prompt.slice(prompt.indexOf("Test checklist."));

  test("a checklist match needs a defect, trigger, impact and evidence, else it is advice", () => {
    for (const checkingFixes of [false, true]) {
      const prompt = buildPrompt({ ...INPUT, round: checkingFixes ? 2 : 1, checkingFixes });
      const tests = TESTS_TEXT(prompt);
      expect(
        count(prompt, "a test that matches one is a major finding only when you can also state"),
      ).toBe(1);
      expect(tests).toContain("A match without these is advice, not a major finding:");
      expect(prompt).not.toContain("a test that matches one is a major finding:");
    }
  });

  test("the prompt separates the retained concrete findings from the theoretical one", () => {
    const path = "test/fixtures/review-prompts/code/regression-findings.json";
    expect(existsSync(path)).toBe(true);
    const Case = z.object({
      label: z.enum(["concrete", "theoretical"]),
      source: z.string().min(1),
      text: z.string().min(1),
    });
    const { cases } = z
      .object({ cases: z.array(Case) })
      .parse(JSON.parse(readFileSync(path, "utf8")));
    expect(cases.filter((c) => c.label === "concrete").length).toBeGreaterThan(0);
    expect(cases.filter((c) => c.label === "theoretical").length).toBeGreaterThan(0);
    for (const checkingFixes of [false, true]) {
      const prompt = buildPrompt({ ...INPUT, round: checkingFixes ? 2 : 1, checkingFixes });
      const rule = prompt.slice(
        prompt.indexOf("- Blocking calibration."),
        prompt.indexOf("- Prefer the smallest"),
      );
      expect(count(prompt, "- Blocking calibration.")).toBe(1);
      for (const part of [
        "including one from the test checklist",
        "the agreed requirement or the concrete defect it breaks",
        "a realistic trigger",
        "the user impact",
        "evidence",
        "is advice, not a `blocker` or a `major` finding",
        "theoretical concerns and unrelated improvements are advice",
      ]) {
        expect(rule).toContain(part);
      }
    }
  });
});

describe("the review prompt's frozen form rule", () => {
  const FROZEN =
    "If the card's Decided section freezes a supported form, a finding that rests on a different, invented form is advisory and never a blocker.";
  const FROZEN_PRIOR =
    "When you check `prior_findings`, apply the same rule: a prior finding that rests on an invented form that differs from a form frozen in the card's Decided section is advisory and never a blocker.";

  test("the initial prompt states the frozen form rule once, in the rules", () => {
    const prompt = buildPrompt(INPUT);
    expect(count(prompt, FROZEN)).toBe(1);
    expect(prompt.indexOf(FROZEN)).toBeGreaterThan(prompt.indexOf("Rules:"));
    expect(prompt.indexOf(FROZEN)).toBeLessThan(prompt.indexOf("Test checklist."));
  });

  test("the follow-up prompt for prior_findings states the same rule", () => {
    const prompt = buildPrompt({ ...INPUT, round: 2, checkingFixes: true });
    expect(count(prompt, FROZEN)).toBe(1);
    expect(count(prompt, FROZEN_PRIOR)).toBe(1);
    expect(prompt.indexOf(FROZEN_PRIOR)).toBeLessThan(prompt.indexOf("Test checklist."));
  });
});

describe("the review prompt's load rule", () => {
  test("it tells the reviewer to flag a real-time wait and to allow one with a reason", () => {
    const prompt = buildPrompt(INPUT);
    expect(prompt).toContain(
      "Raise a finding for a test that the diff adds or changes when it waits on real time",
    );
    expect(prompt).toContain("or races a real process without a stated reason");
    expect(prompt).toContain("A real wait with a one-line reason in the test is not a finding");
  });
});
