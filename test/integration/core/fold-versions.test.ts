/**
 * Each stored fold against its definition at the latest release tag: a fold whose file
 * changed must raise its `version`, so a store built by the release is built again.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { type FoldFile, foldFileOf, foldVersionProblems } from "../../helpers/fold-versions.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const DIR = "src/core/folds";
// A git read ends at once; the limit only stops a hang.
const GIT_MS = 10_000;

async function git(args: readonly string[]): Promise<string> {
  const out = await exec({
    cmd: "git",
    args: [...args],
    purpose: "test: read the release tag",
    timeoutMs: GIT_MS,
    cwd: REPO_ROOT,
  });
  if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
  return out.stdout;
}

const folds = (texts: readonly string[]): FoldFile[] =>
  texts.map(foldFileOf).filter((f) => f !== null);

test("a fold that changed since the latest release has a higher version", async () => {
  const tag = (await git(["describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD"])).trim();
  expect(tag).toMatch(/^v\d+\.\d+\.\d+$/);
  const listed = (await git(["ls-tree", "--name-only", `${tag}:src/core`])).split("\n");
  const paths = listed.includes("folds")
    ? (await git(["ls-tree", "--name-only", `${tag}:${DIR}`])).split("\n").filter((p) => p !== "")
    : [];
  const released = folds(await Promise.all(paths.map((p) => git(["show", `${tag}:${DIR}/${p}`]))));
  const current = folds(
    readdirSync(join(REPO_ROOT, DIR)).map((p) => readFileSync(join(REPO_ROOT, DIR, p), "utf8")),
  );
  expect(current.length).toBeGreaterThan(0);
  expect(new Set(current.map((f) => f.name)).size).toBe(current.length);
  expect(foldVersionProblems(released, current)).toEqual([]);
});
