/**
 * scripts/test-run.sh, the test gate: a full run whose unit tier failed or was killed skips the
 * binary build and the integration tier, and a run with named files still runs each file.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { caseDir, gate, QUICK_S, TEST_MS } from "../../helpers/test-run-fixture.ts";

const PASSING = 'import { test } from "bun:test";\ntest("ok", () => {});\n';
const FAILING =
  'import { expect, test } from "bun:test";\ntest("breaks unit", () => expect(1).toBe(2));\n';
const KILLED = 'process.kill(process.pid, "SIGKILL");\n';

/** A tree with one unit file and one integration file that writes a marker. */
function tree(unit: string, args?: string[]) {
  const dir = caseDir();
  const buildLog = join(dir, "build.log");
  const marker = join(dir, "marker");
  return {
    buildLog,
    marker,
    spec: {
      files: {
        "test/unit/a.test.ts": unit,
        "test/integration/m.test.ts": `import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("marks", () => writeFileSync(${JSON.stringify(marker)}, "x"));\n`,
      },
      budgets: { "m.test.ts": QUICK_S },
      realBun: true,
      git: true,
      ...(args === undefined ? {} : { args }),
      env: { DEVD_TEST_RUN_BUILD_CMD: `echo built >> ${JSON.stringify(buildLog)}; : > "$1"` },
    },
  };
}

/** The files of the one attempt the gate kept in the git dir of the tree. */
function attemptFile(root: string, name: string): string {
  const attempts = join(root, ".git/devd-test-run/attempts");
  const dir = readdirSync(attempts)[0] ?? "";
  return readFileSync(join(attempts, dir, name), "utf8");
}

const builds = (log: string): string[] =>
  existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];

describe("scripts/test-run.sh unit tier fails first", () => {
  test.concurrent(
    "a failed unit test ends the run before the build and the integration tier",
    async () => {
      const t = tree(FAILING);
      const r = await gate(t.spec);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("failed unit file: test/unit/a.test.ts");
      expect(attemptFile(r.root, "failed.txt")).toContain("failed unit file: test/unit/a.test.ts");
      expect(attemptFile(r.root, "unit.junit.xml")).toContain('name="breaks unit"');
      expect(attemptFile(r.root, "unit.junit.xml")).toContain("<failure");
      expect(r.out).toContain("integration tier: did not run because the unit tier failed");
      expect(builds(t.buildLog)).toEqual([]);
      expect(existsSync(t.marker)).toBe(false);
    },
    TEST_MS,
  );

  test.concurrent(
    "a unit file killed by a signal ends the run the same way",
    async () => {
      const t = tree(KILLED);
      const r = await gate(t.spec);
      expect(r.code).toBe(1);
      expect(r.out).toContain("the unit tier failed (exit 137)");
      expect(attemptFile(r.root, "failed.txt")).toContain(
        "failed unit file: test/unit/a.test.ts (the unit tier was killed by SIGKILL;",
      );
      expect(r.out).toContain("integration tier: did not run because the unit tier failed");
      expect(builds(t.buildLog)).toEqual([]);
      expect(existsSync(t.marker)).toBe(false);
    },
    TEST_MS,
  );

  test.concurrent(
    "a passing unit tier builds once and runs the integration tier",
    async () => {
      const t = tree(PASSING);
      const r = await gate(t.spec);
      expect(r.code).toBe(0);
      expect(builds(t.buildLog)).toHaveLength(1);
      expect(existsSync(t.marker)).toBe(true);
    },
    TEST_MS,
  );

  test.concurrent(
    "named files all run even when the unit test fails",
    async () => {
      const t = tree(FAILING, ["test/unit/a.test.ts", "test/integration/m.test.ts"]);
      const r = await gate(t.spec);
      expect(r.code).not.toBe(0);
      expect(existsSync(t.marker)).toBe(true);
    },
    TEST_MS,
  );
});
