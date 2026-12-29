import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

/** The function is loaded inside each test, so a base without it fails by assertion. */
async function check(criterion: string) {
  const mod = await import("../../../src/core/card-sections.ts").catch(() => null);
  expect(mod?.gateCriterionCheck).toBeDefined();
  const problem =
    mod?.gateCriterionCheck(
      `## Acceptance criteria\n\nC1 | kind: pre-merge | assert: ${criterion}\n`,
    ) ?? null;
  return {
    problem,
    text: problem === null ? "" : (mod?.describeGateCriterionProblem(problem) ?? ""),
  };
}

const RULE = "within 10 percent of the `after` value in `## Gate time`";

describe("gateCriterionCheck", () => {
  test.each([
    "[unit] `bun run test:gate` passes under the 300 s ceiling",
    "[unit] `bun run test:gate` passes under 300 seconds",
  ])("refuses a fixed limit: %s", async (c) => {
    const { problem, text } = await check(c);
    expect(problem?.kind).toBe("fixed-limit");
    expect(text).toContain(RULE);
  });

  test("accepts the measured criterion that states main under the same load", async () => {
    const { problem } = await check(
      "[pre-merge] the gate time measured on the branch is within 10 percent of the after value in Gate time, and the gate time of main measured under the same load is stated",
    );
    expect(problem).toBeNull();
  });

  test.each(["[unit]", "[local-stack]"])(
    "accepts the wording the refusal quotes with %s",
    async (tag) => {
      const quoted =
        "the gate time measured on the card's branch is within 10 percent of the `after` value in `## Gate time`, and main measured under the same load is stated";
      for (const c of [`${tag} ${quoted}`, `${tag} ${quoted}.`]) {
        expect((await check(c)).problem).toBeNull();
      }
    },
  );

  test("refuses a comma form where another subject of main is measured", async () => {
    const { problem } = await check(
      "[unit] the gate time measured on the branch is within 10 percent of the after value in Gate time, and main memory use measured under the same load is stated",
    );
    expect(problem?.kind).toBe("no-main-time");
  });

  test("refuses the measured criterion without the main time", async () => {
    const { problem, text } = await check(
      "[pre-merge] the gate time measured on the branch is within 10 percent of the after value in Gate time",
    );
    expect(problem?.kind).toBe("no-main-time");
    expect(text).toContain(RULE);
  });

  test("accepts a wrapped statement of main under the same load", async () => {
    const { problem } = await check(
      "[pre-merge] the gate time measured on the branch is within 10 percent of the after value\n   in Gate time, and the gate time of main measured\n   under the same load is stated",
    );
    expect(problem).toBeNull();
  });

  test("accepts a criterion that asserts the unchanged ceiling", async () => {
    const { problem } = await check("[unit] the default gate ceiling_s is still 300 s");
    expect(problem).toBeNull();
  });

  test("accepts a quoted refusal example", async () => {
    const { problem } = await check(
      '[unit] a card with the criterion "`bun run test:gate` passes under the 300 s ceiling" is refused',
    );
    expect(problem).toBeNull();
  });

  test("refuses a quoted limit that a criterion imposes", async () => {
    const { problem } = await check('[unit] the gate passes "under the 300 s ceiling"');
    expect(problem?.kind).toBe("fixed-limit");
  });

  test("accepts the main statement from outside the criteria", async () => {
    const mod = await import("../../../src/core/card-sections.ts").catch(() => null);
    expect(mod?.gateCriterionCheck).toBeDefined();
    const text =
      "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: the gate time on the branch is within 10 percent of the after value\n\n## Notes\n\nthe gate time of main was measured under the same load\n";
    expect(mod?.gateCriterionCheck(text)).toBeNull();
  });

  test("refuses unrelated mentions of main and same load", async () => {
    const mod = await import("../../../src/core/card-sections.ts").catch(() => null);
    expect(mod?.gateCriterionCheck).toBeDefined();
    const text =
      "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: the gate time on the branch is within 10 percent of the after value\n\n## Notes\n\nThe main loop is unchanged.\n\nThe unit tests run under the same load as before.\n";
    expect(mod?.gateCriterionCheck(text)?.kind).toBe("no-main-time");
  });

  test("refuses main and same load without a gate statement, no period between", async () => {
    const mod = await import("../../../src/core/card-sections.ts").catch(() => null);
    expect(mod?.gateCriterionCheck).toBeDefined();
    const text =
      "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: the gate time on the branch is within 10 percent of the after value\n\n## Notes\n\nThe main loop is unchanged, and the unit tests run under the same load as before\n";
    expect(mod?.gateCriterionCheck(text)?.kind).toBe("no-main-time");
  });

  test("refuses all three keywords in unrelated clauses", async () => {
    const mod = await import("../../../src/core/card-sections.ts").catch(() => null);
    expect(mod?.gateCriterionCheck).toBeDefined();
    const text =
      "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: the gate time on the branch is within 10 percent of the after value\n\n## Notes\n\nThe main loop is unchanged, the gate is stable, and the tests run under the same load\n";
    expect(mod?.gateCriterionCheck(text)?.kind).toBe("no-main-time");
  });

  test("refuses measured in an unrelated clause", async () => {
    const mod = await import("../../../src/core/card-sections.ts").catch(() => null);
    expect(mod?.gateCriterionCheck).toBeDefined();
    const text =
      "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: the gate time on the branch is within 10 percent of the after value\n\n## Notes\n\nThe gate time of main is long, the branch was measured, and tests run under the same load\n";
    expect(mod?.gateCriterionCheck(text)?.kind).toBe("no-main-time");
  });

  test("accepts a main statement with a parenthesis", async () => {
    const { problem } = await check(
      "[pre-merge] the gate time on the branch is within 10 percent of the after value, and the gate time of main (289.4 s, or so) was measured under the same load",
    );
    expect(problem).toBeNull();
  });

  test("refuses a comma aside that measures another subject", async () => {
    const mod = await import("../../../src/core/card-sections.ts").catch(() => null);
    expect(mod?.gateCriterionCheck).toBeDefined();
    const text =
      "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: the gate time on the branch is within 10 percent of the after value\n\n## Notes\n\nThe gate time of main is long, the unit tests were measured, under the same load\n";
    expect(mod?.gateCriterionCheck(text)?.kind).toBe("no-main-time");
  });

  test("accepts a main statement that holds a decimal measurement", async () => {
    const { problem } = await check(
      "[pre-merge] the gate time on the branch is within 10 percent of the after value, and the main gate time of 289.4 s was measured under the same load",
    );
    expect(problem).toBeNull();
  });

  test("accepts the main statement from another criterion", async () => {
    const mod = await import("../../../src/core/card-sections.ts").catch(() => null);
    expect(mod?.gateCriterionCheck).toBeDefined();
    const text =
      "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: the gate time on the branch is within 10 percent of the after value\nC2 | kind: pre-merge | assert: the gate time of main measured under the same load is stated\n";
    expect(mod?.gateCriterionCheck(text)).toBeNull();
  });

  test("ignores a criterion that is not about the gate", async () => {
    expect((await check("[unit] a call waits 300 seconds")).problem).toBeNull();
  });
});

describe("role texts", () => {
  const SENTENCE =
    "the gate time measured on the card's branch is within 10 percent of the `after` value in `## Gate time`, and main measured under the same load is stated\"; never write a fixed 300 s or 300 seconds gate limit.";
  const TL_SENTENCE =
    "the gate time measured on the card's branch is within 10 percent of the `after` value in `## Gate time`, and main measured under the same load is stated\"";
  test.each(["roles/em-reference.md", "roles/tl-reference.md"])("%s holds the rule", (f) => {
    const text = readFileSync(join(REPO_ROOT, f), "utf8");
    if (f.includes("tl-")) {
      expect(text).toContain(TL_SENTENCE);
      expect(text).toContain("write a fixed 300 s or 300 seconds gate limit");
      return;
    }
    expect(text).toContain(SENTENCE);
  });
});
