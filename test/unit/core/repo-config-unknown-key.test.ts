import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeConfigError, loadRepoConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = { lint: ["true"], test: ["true"], test_report: ".devd/junit.xml" };

function load(verify: unknown) {
  const path = join(tempDir("repo-config-unknown-key-"), "config.json");
  writeFileSync(path, JSON.stringify({ ...BASE, verify }));
  return loadRepoConfig(path);
}

test("an unknown verify key is refused with the unknown-key message", () => {
  const r = load({ not_a_key: 1 });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(describeConfigError(r.error)).toContain("verify.not_a_key: unknown key");
});

test("verify.targeted_cmd is accepted", () => {
  const r = load({ targeted_cmd: "bun test {files}", test_globs: ["test/**/*.test.ts"] });
  expect(r.ok).toBe(true);
  if (r.ok) expect(r.value.verify?.targeted_cmd).toBe("bun test {files}");
});
