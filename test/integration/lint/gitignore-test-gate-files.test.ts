/** The test gate writes .devd/test-*.tsv; they must be ignored so release.sh sees a clean tree. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ROOT = join(import.meta.dir, "../../..");
const FILES = [".devd/test-load.tsv", ".devd/test-overrun.tsv"];

/** Run one git call in the temp repo; five of them at 2 s each make the longest chain 10 s. */
function git(repo: string, args: string[]) {
  return exec({
    cmd: "git",
    args,
    purpose: "test: gitignore check",
    // hygiene-allow real-deadline: a hang guard on a local git call that ends at once.
    timeoutMs: 2000,
    cwd: repo,
    env: childEnv(tempDir()),
  });
}

/** A fresh repo with no template, so it has no info/exclude, holding the given .gitignore. */
async function repoWith(gitignore: string): Promise<string> {
  const repo = tempDir();
  const template = join(tempDir(), "empty");
  mkdirSync(template);
  const init = await git(repo, ["init", "--quiet", `--template=${template}`]);
  expect(init.exitCode).toBe(0);
  writeFileSync(join(repo, ".gitignore"), gitignore);
  return repo;
}

const checkIgnore = (repo: string, f: string) =>
  git(repo, ["-c", "core.excludesFile=/dev/null", "check-ignore", "-v", f]);

test("the root .gitignore ignores the test gate tsv files, and the rule is what does it", async () => {
  const text = readFileSync(join(ROOT, ".gitignore"), "utf8");
  const repo = await repoWith(text);
  for (const f of FILES) {
    const r = await checkIgnore(repo, f);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.startsWith(".gitignore:")).toBe(true);
  }
  // Without the rule the same files must not match, so removing it fails the test.
  writeFileSync(
    join(repo, ".gitignore"),
    text
      .split("\n")
      .filter((l) => l !== "/.devd/test-*.tsv")
      .join("\n"),
  );
  for (const f of FILES) expect((await checkIgnore(repo, f)).exitCode).toBe(1);
}, 11_000);
