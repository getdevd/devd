/**
 * scripts/test-run.sh, the test gate: a run leaves its unit report at .devd/junit.xml, the
 * `test_report` that the repo config names, whether the run passes or fails.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gate, QUICK_S } from "../../helpers/test-run-fixture.ts";

/** The deadline of one gate run; each test makes one run. */
const GATE_S = 15;
const TEST_MS = GATE_S * 1000 + 5_000;
const PASS = 'import { test } from "bun:test";\ntest("ok", () => {});\n';
const FAIL = 'import { expect, test } from "bun:test";\ntest("breaks", () => expect(1).toBe(2));\n';

describe("scripts/test-run.sh repo report", () => {
  test.concurrent(
    "a passing run writes the unit report at .devd/junit.xml",
    async () => {
      const r = await gate({
        // hygiene-allow real-deadline: a bound on the child; the fake gate ends at once.
        timeoutMs: GATE_S * 1000,
        files: { "test/unit/a.test.ts": PASS, "test/integration/one.test.ts": PASS },
        budgets: { "one.test.ts": QUICK_S },
        realBun: true,
        git: true,
      });
      expect(r.code).toBe(0);
      const report = join(r.root, ".devd/junit.xml");
      expect(existsSync(report)).toBe(true);
      expect(existsSync(report) && readFileSync(report, "utf8")).toContain('name="ok"');
    },
    TEST_MS,
  );

  test.concurrent(
    "a failing run lists the failed test in .devd/junit.xml",
    async () => {
      const r = await gate({
        // hygiene-allow real-deadline: a bound on the child; the fake gate ends at once.
        timeoutMs: GATE_S * 1000,
        files: { "test/unit/a.test.ts": FAIL, "test/integration/one.test.ts": PASS },
        budgets: { "one.test.ts": QUICK_S },
        realBun: true,
        git: true,
      });
      expect(r.code).toBe(1);
      const report = join(r.root, ".devd/junit.xml");
      expect(existsSync(report)).toBe(true);
      const xml = existsSync(report) ? readFileSync(report, "utf8") : "";
      expect(xml).toContain('name="breaks"');
      expect(xml).toContain("<failure");
      // The last lines name the failed test, for a caller that keeps only the end of the output.
      expect(r.out.trimEnd().split("\n").slice(-5)).toContain(
        "unit test failed: test/unit/a.test.ts > breaks",
      );
    },
    TEST_MS,
  );
});
