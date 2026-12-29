/** FixtureRepo copies the `test` tree only for the checks that read it. */
import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { copiedEntries, copyRepo, readsTests } from "../../helpers/fixture-copy.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The files `FixtureRepo.create` copies for these checks. */
function copiedFiles(checks?: readonly string[]): number {
  let n = 0;
  for (const entry of copiedEntries(checks)) {
    const path = join(REPO_ROOT, entry);
    try {
      n += readdirSync(path, { recursive: true, withFileTypes: true }).filter((e) =>
        e.isFile(),
      ).length;
    } catch {
      n += 1; // a plain file
    }
  }
  return n;
}

test("unrelated checks get no test tree", () => {
  for (const checks of [["biome"], ["gitleaks"], ["shellcheck", "audit"], ["gitleaks", "audit"]]) {
    expect(readsTests(checks)).toBe(false);
    expect(copiedEntries(checks)).not.toContain("test");
    expect(copiedEntries(checks)).toContain("src");
  }
  // Test hygiene, test tiers, knip and tsc read it, and so does a fixture for every check.
  for (const checks of [
    ["test-hygiene"],
    ["test-tiers"],
    ["knip"],
    ["tsc"],
    ["dependency-cruiser"],
    undefined,
  ]) {
    expect(readsTests(checks)).toBe(true);
    expect(copiedEntries(checks)).toContain("test");
  }
  expect(copiedFiles(["biome"])).toBeLessThan(copiedFiles(["test-hygiene"]));
  expect(copiedFiles(["biome"])).toBeLessThan(copiedFiles());
});

test("a copy for an unrelated check has an empty test directory, and a copy for hygiene the whole tree", () => {
  const light = tempDir("fixture-light-");
  const full = tempDir("fixture-full-");
  copyRepo(light, ["biome"]);
  copyRepo(full, ["test-hygiene"]);
  expect(readdirSync(join(light, "test"))).toEqual([]);
  expect(readdirSync(join(light, "src")).length).toBeGreaterThan(0);
  expect(readdirSync(join(full, "test")).sort()).toEqual(
    readdirSync(join(REPO_ROOT, "test")).sort(),
  );
  const count = (dir: string) =>
    readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
  expect(count(light)).toBeLessThan(count(full));
});
