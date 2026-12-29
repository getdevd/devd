import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readJunit } from "../../../src/verify/junit.ts";
import { tempDir } from "../../helpers/tmp.ts";

const XML =
  '<testsuites><testsuite name="test/x.test.ts">' +
  '<testcase name="fixed"><failure type="AssertionError" message="m"/></testcase>' +
  '<testcase name="broken one"><error message="boom"/></testcase>' +
  '<testcase name="broken two"><failure type="TypeError" message="nope"/></testcase>' +
  '<testcase name="fine"/></testsuite></testsuites>';

function parsed() {
  const report = readJunit(XML);
  if (!report.ok) throw new Error(report.error);
  return report.value;
}

test("the unrelated base failures line is followed by each failing test name", async () => {
  const mod = await import("../../../src/verify/verify.ts");
  expect(mod.provingTests).toBeDefined();
  const res = mod.provingTests(parsed());
  if (res.ok || res.error.kind !== "no-proof") throw new Error("expected no-proof");
  const [first, ...rest] = res.error.detail.split("\n");
  expect(first).toContain("unrelated failures: 2");
  expect(rest).toEqual([
    "unrelated base failures:",
    "  test/x.test.ts > broken one",
    "  test/x.test.ts > broken two",
  ]);
});

test("the stage report is written under the run record and holds every test", async () => {
  const mod = await import("../../../src/verify/verify.ts");
  expect(mod.saveStageReport).toBeDefined();
  const root = tempDir("base-report");
  const file = mod.saveStageReport(root, "tree1", parsed());
  expect(file).toBe(join(root, ".devd", "base-stage-report-tree1-1.txt"));
  const text = readFileSync(file, "utf8");
  expect(text).toContain("assertion-failure\ttest/x.test.ts > fixed");
  expect(text).toContain("error\ttest/x.test.ts > broken one");
  expect(text).toContain("passed\ttest/x.test.ts > fine");
  const other = readJunit(
    '<testsuites><testsuite name="s"><testcase name="later"/></testsuite></testsuites>',
  );
  if (!other.ok) throw new Error(other.error);
  const again = mod.saveStageReport(root, "tree1", other.value);
  expect(again).toBe(join(root, ".devd", "base-stage-report-tree1-2.txt"));
  expect(readFileSync(file, "utf8")).toBe(text);
  expect(readFileSync(again, "utf8")).toContain("passed\ts > later");
});
