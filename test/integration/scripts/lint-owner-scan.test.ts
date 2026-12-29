/** The lint owner-scan step on temp git trees. All samples and rules are placeholders built here. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STEP = join(REPO_ROOT, "scripts/lint-owner-scan.sh");

async function git(cwd: string, ...args: string[]) {
  const r = await exec({
    cmd: "git",
    args,
    purpose: "build a fixture tree",
    // hygiene-allow real-deadline: kill limit for a child that ends at once; it does not decide the result.
    timeoutMs: 5_000,
    cwd,
    env: childEnv(cwd),
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

/** A temp git repo that tracks one file with the given text. */
async function tree(text: string): Promise<string> {
  const dir = tempDir("lint-owner-scan");
  await git(dir, "init", "-q");
  writeFileSync(join(dir, "note.txt"), text);
  await git(dir, "add", "note.txt");
  return dir;
}

async function step(cwd: string, rules: string) {
  const r = await exec({
    cmd: "bash",
    args: [STEP, "."],
    purpose: "run the lint owner-scan step",
    // hygiene-allow real-deadline: kill limit for a child that ends at once; it does not decide the result.
    timeoutMs: 5_000,
    cwd,
    env: childEnv(cwd, { OWNER_SCAN_RULES: rules }),
  });
  return { code: r.exitCode, out: r.stdout.trim() };
}

function rulesFile(text: string): string {
  const p = join(tempDir("lint-owner-scan-rules"), "rules");
  writeFileSync(p, text);
  return p;
}

describe("lint owner-scan step", () => {
  test("fails with a hit line naming the file when a tracked file matches a rule", async () => {
    const dir = await tree("a zzmarker here\n");
    const r = await step(dir, rulesFile("zzmark(er)\n"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("note.txt:1:");
  });

  test("passes when no tracked file matches", async () => {
    const dir = await tree("nothing to see\n");
    const r = await step(dir, rulesFile("zzmark(er)\n"));
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
  });

  test("prints one warning line and passes when the rules file is missing", async () => {
    const dir = await tree("a zzmarker here\n");
    const r = await step(dir, join(dir, "no-such-rules"));
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toHaveLength(1);
    expect(r.out).toContain("skipped");
  });

  test("prints one warning line and passes when the rules file is empty", async () => {
    const dir = await tree("a zzmarker here\n");
    const r = await step(dir, rulesFile("# only a comment\n\n"));
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toHaveLength(1);
    expect(r.out).toContain("skipped");
  });
});
