import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeConfigError, loadRepoConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

function load(json: unknown) {
  const path = join(tempDir("build-only-config-"), "config.json");
  writeFileSync(path, JSON.stringify(json));
  return loadRepoConfig(path);
}

const LINT = { lint: ["stub-lint"] };
const TESTS = { test: ["stub-test"], test_report: ".devd/junit.xml" };

test("build_only alone parses", () => {
  const r = load({ ...LINT, build_only: ["stub-build"] });
  expect(r.ok).toBe(true);
  if (r.ok) expect(r.value.build_only).toEqual(["stub-build"]);
});

test("build_only with test and test_report parses", () => {
  expect(load({ ...LINT, ...TESTS, build_only: ["stub-build"] }).ok).toBe(true);
});

test("test and test_report alone parse as before", () => {
  const r = load({ ...LINT, ...TESTS });
  expect(r.ok).toBe(true);
  if (r.ok) expect(r.value.build_only).toBeUndefined();
});

test("none of build_only, test and test_report fails with a named error", () => {
  const r = load({ ...LINT });
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(describeConfigError(r.error)).toContain(
      "repo config needs build_only, or both test and test_report",
    );
  }
});

test("test without test_report fails the same way", () => {
  const r = load({ ...LINT, test: ["stub-test"] });
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(describeConfigError(r.error)).toContain(
      "repo config needs build_only, or both test and test_report",
    );
  }
});
