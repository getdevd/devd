/**
 * scripts/test-run.sh, the test gate: each attempt keeps its own reports, and a failed run
 * names every failing unit and integration file with the path of its report.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { gate, QUICK_S, type Tree } from "../../helpers/test-run-fixture.ts";

/** The deadline of each child; the longest chain is git, then two gate runs: 3 x 15 s. */
const GATE_S = 15;
const TEST_MS = 3 * GATE_S * 1000 + 5_000;
// hygiene-allow real-deadline: a bound on each child; the fake gate ends at once.
const attempt = (tree: Tree) => gate({ timeoutMs: GATE_S * 1000, ...tree });
const PASS = 'import { test } from "bun:test";\ntest("ok", () => {});\n';
const FAIL = 'import { expect, test } from "bun:test";\ntest("breaks", () => expect(1).toBe(2));\n';

const failedLines = (out: string): string[] =>
  out.split("\n").filter((l) => l.startsWith("failed "));

describe("scripts/test-run.sh attempt reports", () => {
  test("the script has valid bash syntax", async () => {
    const r = await exec({
      cmd: "bash",
      args: ["-n", join(REPO_ROOT, "scripts/test-run.sh")],
      // hygiene-allow real-deadline: a bound on one bash -n child.
      timeoutMs: 10_000,
      purpose: "test: bash -n on the test gate",
    });
    expect(r.exitCode).toBe(0);
  }, 20_000);

  test.concurrent(
    "a second attempt in the same checkout leaves the first attempt's reports as they were",
    async () => {
      const r = await attempt({
        files: { "test/unit/a.test.ts": FAIL, "test/integration/bad.test.ts": FAIL },
        budgets: { "bad.test.ts": QUICK_S },
        realBun: true,
        git: true,
        // The first run is a failing attempt; the second runs in the same checkout.
        warm: {
          // Between the two runs: copy every file of the first attempt.
          reset: (root) => {
            expect(typeof root).toBe("string");
            const attempts = join(root, ".git/devd-test-run/attempts");
            expect(existsSync(attempts)).toBe(true);
            cpSync(attempts, join(root, "..", "snap"), { recursive: true });
          },
        },
      });
      expect(r.code).toBe(1);
      const attempts = join(r.root, ".git/devd-test-run/attempts");
      expect(existsSync(attempts)).toBe(true);
      // Two attempts leave two dirs; a second run that replaced the first would leave one.
      const dirs = readdirSync(attempts).sort();
      expect(dirs).toHaveLength(2);
      const [first, second] = dirs.map((d) => join(attempts, d));
      expect(first).not.toBe(second);
      // The copy the retry took of the first attempt equals that attempt's files now.
      const snap = join(r.root, "..", "snap");
      expect(existsSync(snap)).toBe(true);
      const copied = readdirSync(snap);
      expect(copied).toHaveLength(1);
      const before = join(snap, copied[0] ?? "");
      expect(readdirSync(before).sort()).toEqual([
        "failed.txt",
        "integration.tsv",
        "unit.junit.xml",
      ]);
      for (const name of readdirSync(before)) {
        expect(readFileSync(join(attempts, copied[0] ?? "", name), "utf8")).toBe(
          readFileSync(join(before, name), "utf8"),
        );
      }
      for (const dir of [first, second]) {
        const rows = readFileSync(join(dir ?? "", "integration.tsv"), "utf8");
        expect(rows).toContain("test/integration/bad.test.ts\t");
        expect(rows).toContain("\tfailed");
        expect(readFileSync(join(dir ?? "", "unit.junit.xml"), "utf8")).toContain("<failure");
        const diagnostic = readFileSync(join(dir ?? "", "failed.txt"), "utf8");
        expect(diagnostic).toContain("failed integration file: test/integration/bad.test.ts");
        expect(diagnostic).toContain("failed unit file: test/unit/a.test.ts");
      }
      expect(first).not.toBe(second);
    },
    TEST_MS,
  );

  test.concurrent(
    "a run with two failing integration files names both with the report path",
    async () => {
      const r = await attempt({
        files: {
          "test/unit/a.test.ts": PASS,
          "test/integration/one.test.ts": FAIL,
          "test/integration/two.test.ts": FAIL,
        },
        budgets: { "one.test.ts": QUICK_S, "two.test.ts": QUICK_S },
        realBun: true,
        git: true,
      });
      expect(r.code).toBe(1);
      const lines = failedLines(r.out).sort();
      expect(lines).toHaveLength(2);
      const attempts = join(r.root, ".git/devd-test-run/attempts");
      const report = join(attempts, readdirSync(attempts)[0] ?? "", "integration.tsv");
      expect(lines).toEqual([
        `failed integration file: test/integration/one.test.ts (report: ${report})`,
        `failed integration file: test/integration/two.test.ts (report: ${report})`,
      ]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a run with two failing unit files and one failing integration file names all three",
    async () => {
      const r = await attempt({
        files: {
          "test/unit/a.test.ts": FAIL,
          "test/unit/b.test.ts": FAIL,
          "test/unit/c.test.ts": PASS,
          "test/integration/one.test.ts": FAIL,
        },
        budgets: { "one.test.ts": QUICK_S },
        realBun: true,
        git: true,
      });
      expect(r.code).toBe(1);
      const lines = failedLines(r.out);
      expect(lines).toHaveLength(3);
      const names = lines.map((l) => /^failed \w+ file: (\S+) /.exec(l)?.[1]).sort();
      expect(names).toEqual([
        "test/integration/one.test.ts",
        "test/unit/a.test.ts",
        "test/unit/b.test.ts",
      ]);
      for (const l of lines) expect(l).toMatch(/\(report: \/.+\.(xml|tsv)\)$/);
    },
    TEST_MS,
  );

  test.concurrent(
    "a passing unit tier with a failing integration file exits non-zero",
    async () => {
      const r = await attempt({
        files: { "test/unit/a.test.ts": PASS, "test/integration/one.test.ts": FAIL },
        budgets: { "one.test.ts": QUICK_S },
        realBun: true,
      });
      expect(r.code).not.toBe(0);
      expect(failedLines(r.out)).toHaveLength(1);
    },
    TEST_MS,
  );

  test.concurrent(
    "a passing run prints no failure line and exits 0",
    async () => {
      const r = await attempt({
        files: { "test/unit/a.test.ts": PASS, "test/integration/one.test.ts": PASS },
        budgets: { "one.test.ts": QUICK_S },
        realBun: true,
      });
      expect(r.code).toBe(0);
      expect(failedLines(r.out)).toEqual([]);
      expect(r.out).not.toContain("test-run FAILED");
    },
    TEST_MS,
  );
});
