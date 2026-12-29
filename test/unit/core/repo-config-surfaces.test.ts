import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRepoConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = { lint: ["true"], test: ["true"], test_report: ".devd/junit.xml" };
const MAIN = { name: "api", base_url: "https://a.example.com", version_path: "/version" };
const WEB = {
  name: "web",
  base_url: "https://w.example.com",
  version_path: "/version",
  paths: ["web/**"],
};

function load(pmv_environment: unknown) {
  const path = join(tempDir("repo-config-surfaces-"), "config.json");
  writeFileSync(path, JSON.stringify({ ...BASE, pmv_environment }));
  return loadRepoConfig(path);
}

test("a valid surface and a config with no surfaces load", () => {
  expect(load({ ...MAIN, surfaces: [WEB] }).ok).toBe(true);
  expect(load(MAIN).ok).toBe(true);
});

test.each([
  ["an installed environment", { name: "devd", installed: true, surfaces: [WEB] }],
  ["an empty list", { ...MAIN, surfaces: [] }],
  ["two entries with one name", { ...MAIN, surfaces: [WEB, WEB] }],
  ["an entry named like the environment", { ...MAIN, surfaces: [{ ...WEB, name: "api" }] }],
  ["an entry with no version_path", { ...MAIN, surfaces: [{ ...WEB, version_path: undefined }] }],
  ["an entry with no paths", { ...MAIN, surfaces: [{ ...WEB, paths: [] }] }],
  ["an empty glob", { ...MAIN, surfaces: [{ ...WEB, paths: [""] }] }],
  ["a glob that starts with /", { ...MAIN, surfaces: [{ ...WEB, paths: ["/web/**"] }] }],
  ["a glob with ..", { ...MAIN, surfaces: [{ ...WEB, paths: ["src/../web/**"] }] }],
])("%s is refused", (_name, env) => {
  expect(load(env).ok).toBe(false);
});
