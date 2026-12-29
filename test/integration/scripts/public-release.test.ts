/**
 * The public repository: install.sh defaults to getdevd/devd, release.sh makes the first
 * release of a repository with no version tag and attaches install.sh, and the README and the
 * plugin files name the public repository. `test/helpers/public-release-probe.worker.ts --probe` runs the
 * real Bash scripts with stubs on PATH for curl, gh, devd and bun; nothing reaches the network.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The longest one run of the probes may take. */
const STEP_MS = 30_000;
const BUDGET = 130_000;
const VERSION_FILES = [
  "package.json",
  "plugin/.claude-plugin/plugin.json",
  ".claude-plugin/marketplace.json",
];

/** A tree with the real scripts and version 1.2.3 in the three version files. */
function sourceTree(): string {
  const tree = tempDir();
  mkdirSync(join(tree, "scripts"));
  mkdirSync(join(tree, "plugin/.claude-plugin"), { recursive: true });
  mkdirSync(join(tree, ".claude-plugin"));
  for (const s of ["release.sh", "install.sh"])
    cpSync(join(REPO_ROOT, "scripts", s), join(tree, "scripts", s));
  for (const f of VERSION_FILES) writeFileSync(join(tree, f), '{\n  "version": "1.2.3"\n}\n');
  writeFileSync(join(tree, ".gitignore"), "dist/\n");
  return tree;
}

/** Runs both probes on a fresh tree; the facts come back as the JSON the script prints. */
async function probe(repo?: string) {
  const args = [
    "test/helpers/public-release-probe.worker.ts",
    "--probe",
    sourceTree(),
    "--work",
    tempDir(),
  ];
  if (repo !== undefined) args.push("--repo", repo);
  const res = await exec({
    cmd: "bun",
    args,
    purpose: "test: public-release-check probe",
    timeoutMs: STEP_MS,
    cwd: REPO_ROOT,
  });
  expect(res.exitCode).toBe(0);
  return JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "");
}

const read = (p: string) => readFileSync(join(REPO_ROOT, p), "utf8");

describe("public repository", () => {
  test(
    "install.sh with no repository asks getdevd/devd, and a set repository wins",
    async () => {
      const unset = await probe();
      expect(unset.installer.urls[0]).toBe("https://github.com/getdevd/devd/releases/latest");
      const set = await probe("o/r");
      expect(set.installer.urls[0]).toBe("https://github.com/o/r/releases/latest");
    },
    BUDGET,
  );

  test(
    "release.sh in a repository with no version tag tags 1.2.4, makes one pre-release with install.sh, and a rerun makes no second tag",
    async () => {
      const r = (await probe()).release;
      expect(r.codes).toEqual([0, 0]);
      expect(r.originTags).toEqual(["v1.2.4"]);
      expect(r.localTags).toEqual(["v1.2.4"]);
      expect(r.creates.length).toBe(1);
      expect(r.creates[0]).toContain("--prerelease");
      expect(r.creates[0]).toMatch(/\/install\.sh /);
      expect(r.installShIdentical).toEqual([true]);
      expect(r.forbidden).toEqual([]);
    },
    BUDGET,
  );

  test("the README, the plugin files and the installer name getdevd/devd", () => {
    const readme = read("README.md");
    expect(readme).toContain("getdevd/devd");
    expect(readme).not.toContain("REPO=");
    expect(readme).not.toContain("DEVD_RELEASE_REPO");
    for (const f of ["plugin/.claude-plugin/plugin.json", ".claude-plugin/marketplace.json"]) {
      expect(read(f)).toContain("getdevd/devd");
      expect(read(f)).not.toContain("example-handle");
    }
    expect(read("scripts/install.sh")).toContain("getdevd/devd");
  });
});
