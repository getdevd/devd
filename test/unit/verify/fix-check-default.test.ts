import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readCheck, resolveCheck } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const FILES = ["test/a.test.ts", "test/b c.test.ts"];

function read(fix: { test_files: string[]; command?: string[] }) {
  const path = join(tempDir(), "check.json");
  writeFileSync(path, JSON.stringify({ fix_check: fix }));
  const check = readCheck(path);
  if (!check.ok) throw new Error(`not a check file: ${check.error.kind}`);
  return check.value;
}

function commandOf(result: ReturnType<typeof resolveCheck>): readonly string[] | string {
  if (!result.ok) return result.error.kind;
  return result.value.class === "fix_check" ? result.value.fix.command : "no_behaviour";
}

const config = (verify: object, test_report = ".devd/test-report.json") => ({
  test_report,
  verify,
});

describe("resolveCheck with no command and no fix_check_cmd", () => {
  test("bun test gets the JUnit reporter writing the test_report path", () => {
    const got = resolveCheck(
      read({ test_files: FILES }),
      config({ targeted_cmd: "bun test {files}" }),
    );
    expect(commandOf(got)).toEqual([
      "bun",
      "test",
      ...FILES,
      "--reporter=junit",
      "--reporter-outfile=.devd/test-report.json",
    ]);
  });

  test("a command that names --reporter-outfile gets no more arguments", () => {
    const targeted = "bun test --reporter=junit --reporter-outfile=x.xml {files}";
    const got = resolveCheck(read({ test_files: FILES }), config({ targeted_cmd: targeted }));
    expect(commandOf(got)).toEqual([
      "bun",
      "test",
      "--reporter=junit",
      "--reporter-outfile=x.xml",
      ...FILES,
    ]);
  });

  test("a pytest command with --junitxml gets no more arguments", () => {
    const targeted = "uv run pytest --junitxml=r.xml {files}";
    const got = resolveCheck(read({ test_files: FILES }), config({ targeted_cmd: targeted }));
    expect(commandOf(got)).toEqual(["uv", "run", "pytest", "--junitxml=r.xml", ...FILES]);
  });
});

describe("which command wins", () => {
  const verify = { fix_check_cmd: "run-fix {files}", targeted_cmd: "bun test {files}" };

  test("the check file command beats fix_check_cmd and the targeted command", () => {
    const got = resolveCheck(read({ test_files: FILES, command: ["mine"] }), config(verify));
    expect(commandOf(got)).toEqual(["mine"]);
  });

  test("fix_check_cmd beats the targeted command", () => {
    const got = resolveCheck(read({ test_files: FILES }), config(verify));
    expect(commandOf(got)).toEqual(["run-fix", ...FILES]);
  });

  test("with none of the three the result is check-invalid", () => {
    expect(commandOf(resolveCheck(read({ test_files: FILES }), config({})))).toBe("check-invalid");
  });
});
