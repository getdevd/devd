import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRepoConfig } from "../../../src/core/config.ts";
import { isInputError, readCheck, resolveCheck } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TEMPLATE = "env A=1 run --report=.devd/junit.xml {files} --end";
const withKey = { verify: { fix_check_cmd: TEMPLATE } };

function read(body: unknown) {
  const path = join(tempDir(), "check.json");
  writeFileSync(path, JSON.stringify(body));
  const check = readCheck(path);
  if (!check.ok) throw new Error(`not a check file: ${check.error.kind}`);
  return check.value;
}

function loadVerify(verify: unknown) {
  const path = join(tempDir(), "config.json");
  writeFileSync(
    path,
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml", verify }),
  );
  return loadRepoConfig(path);
}

describe("resolveCheck", () => {
  test("no command: the template with {files} replaced by the test files in order, one argument per path", () => {
    const files = ["test/b.test.ts", "test/a b.test.ts", "test/c;$(x).test.ts"];
    const check = resolveCheck(read({ fix_check: { test_files: files } }), withKey);
    expect(check).toEqual({
      ok: true,
      value: {
        class: "fix_check",
        fix: {
          command: ["env", "A=1", "run", "--report=.devd/junit.xml", ...files, "--end"],
          test_files: files,
        },
      },
    });
  });

  test("a command in the check file is used unchanged, with and without the config key", () => {
    const fix = { command: ["my runner", "x y"], test_files: ["test/a.test.ts"] };
    const input = read({ fix_check: fix, targeted_tests: ["test/a.test.ts"] });
    const want = { ok: true, value: { class: "fix_check", fix, targeted: ["test/a.test.ts"] } };
    expect<unknown>(resolveCheck(input, withKey)).toEqual(want);
    expect<unknown>(resolveCheck(input, {})).toEqual(want);
  });

  test("no command and no config key is an input error that names both ways to give the command", () => {
    const check = resolveCheck(read({ fix_check: { test_files: ["test/a.test.ts"] } }), {});
    if (check.ok) throw new Error("resolved with no command");
    expect(check.error.kind).toBe("check-invalid");
    expect(isInputError(check.error)).toBe(true);
    const detail = check.error.kind === "check-invalid" ? check.error.detail : "";
    expect(detail).toContain("fix_check.command");
    expect(detail).toContain("verify.fix_check_cmd");
  });

  test("a no_behaviour check needs no command", () => {
    const check = resolveCheck(read({ no_behaviour: "docs only" }), {});
    expect(check).toEqual({ ok: true, value: { class: "no_behaviour", reason: "docs only" } });
  });
});

describe("verify.fix_check_cmd in the repo config", () => {
  test("a value with no standalone {files} token is refused at load", () => {
    for (const bad of ["bun test", "bun test prefix{files}", ""]) {
      const loaded = loadVerify({ fix_check_cmd: bad });
      if (loaded.ok) throw new Error(`loaded: ${bad}`);
      expect(JSON.stringify(loaded.error)).toContain("fix_check_cmd");
    }
    expect(loadVerify({}).ok).toBe(true);
  });

  test("a value with the standalone token loads", () => {
    const loaded = loadVerify({ fix_check_cmd: "bun test {files}" });
    if (!loaded.ok) throw new Error(loaded.error.kind);
    expect(loaded.value.verify?.fix_check_cmd).toBe("bun test {files}");
  });
});
