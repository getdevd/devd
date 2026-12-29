/** scripts/owner-scan.sh on temp git trees. All samples and patterns are placeholders built here. */
import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = resolve(import.meta.dir, "../../../scripts/owner-scan.sh");
const EXAMPLE = resolve(import.meta.dir, "../../../scripts/owner-scan.rules.example");

const classes: string[] = ["handle", "email", "name", "vm", "gcp", "tailnet"];
const sample = (c: string) => `zz${c}marker`;
const rules = classes.map((c) => `zz${c}mark(er)`);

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

async function tree(): Promise<string> {
  const dir = tempDir("owner-scan");
  await git(dir, "init", "-q");
  await git(dir, "config", "user.email", "t@example.invalid");
  await git(dir, "config", "user.name", "t");
  return dir;
}

async function run(cwd: string, rulesPath: string, paths: string[] = []) {
  const r = await exec({
    cmd: "bash",
    args: [SCRIPT, ...paths],
    purpose: "run the owner scanner",
    // hygiene-allow real-deadline: kill limit for a child that ends at once; it does not decide the result.
    timeoutMs: 5_000,
    cwd,
    env: childEnv(cwd, { OWNER_SCAN_RULES: rulesPath }),
  });
  return { code: r.exitCode, out: r.stdout, err: r.stderr };
}

function rulesFile(lines: string[]): string {
  const p = join(tempDir("owner-scan-rules"), "rules");
  writeFileSync(p, `${lines.join("\n")}\n`);
  return p;
}

describe("owner-scan", () => {
  test("prints one file:line: match per sample and exits 1", async () => {
    const dir = await tree();
    writeFileSync(
      join(dir, "a.txt"),
      `${classes.map((c) => `pre ${sample(c)} post`).join("\n")}\n`,
    );
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", "x");
    const r = await run(dir, rulesFile(rules));
    expect(r.code).toBe(1);
    expect(r.out.trim().split("\n")).toEqual(classes.map((c, i) => `a.txt:${i + 1}: ${sample(c)}`));
  }, 35_000);

  test("untracked files and the committed example are not reported", async () => {
    const dir = await tree();
    mkdirSync(join(dir, "scripts"));
    expect(existsSync(EXAMPLE)).toBe(true);
    const copy = join(dir, "scripts/owner-scan.rules.example");
    copyFileSync(EXAMPLE, copy);
    writeFileSync(copy, `${sample("handle")}\n`, { flag: "a" });
    writeFileSync(join(dir, "ok.txt"), "clean\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", "x");
    writeFileSync(join(dir, "untracked.txt"), `${sample("email")}\n`);
    const r = await run(dir, rulesFile(rules));
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
  }, 35_000);

  test("blank and comment lines in the rules file match nothing", async () => {
    const dir = await tree();
    // The file holds the exact text of the comment and blank rule lines: a scanner
    // that did not skip them would report a hit.
    writeFileSync(join(dir, "a.txt"), "plain text\n# note\n   \n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", "x");
    const r = await run(dir, rulesFile(["", "# note", "   ", rules[0] ?? ""]));
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
  }, 35_000);

  test("a tracked path with sed-special characters is reported intact", async () => {
    const dir = await tree();
    const name = "a&b|c\\d.txt";
    writeFileSync(join(dir, name), `${sample("vm")}\n`);
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", "x");
    const r = await run(dir, rulesFile(rules));
    expect(r.code).toBe(1);
    expect(r.out).toBe(`${name}:1: ${sample("vm")}\n`);
  }, 35_000);

  test("a missing rules file exits 1 and names the path", async () => {
    const dir = await tree();
    const missing = join(dir, "no-such-rules");
    const r = await run(dir, missing);
    expect(r.code).toBe(1);
    expect(r.err).toContain(missing);
  }, 35_000);

  test("path arguments scan a file outside the repo and exit 1 on a hit", async () => {
    const dir = await tree();
    writeFileSync(join(dir, "ok.txt"), "clean\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", "x");
    const outside = join(tempDir("owner-scan-out"), "f.txt");
    writeFileSync(outside, `${sample("vm")}\n`);
    const r = await run(dir, rulesFile(rules), [outside]);
    expect(r.code).toBe(1);
    expect(r.out).toBe(`${outside}:1: ${sample("vm")}\n`);
  }, 35_000);

  test("path arguments limit a directory scan and exit 0 without a hit", async () => {
    const dir = await tree();
    mkdirSync(join(dir, "clean"));
    mkdirSync(join(dir, "dirty"));
    writeFileSync(join(dir, "clean/a.txt"), "clean\n");
    writeFileSync(join(dir, "dirty/b.txt"), `${sample("vm")}\n`);
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", "x");
    const ok = await run(dir, rulesFile(rules), ["clean"]);
    expect(ok.code).toBe(0);
    expect(ok.out).toBe("");
    const bad = await run(dir, rulesFile(rules), ["clean", "dirty"]);
    expect(bad.code).toBe(1);
    expect(bad.out).toBe(`dirty/b.txt:1: ${sample("vm")}\n`);
    const missing = await run(dir, rulesFile(rules), ["nope"]);
    expect(missing.code).toBe(1);
  }, 35_000);

  test("outside a git tree it exits 1", async () => {
    const r = await run(tempDir("owner-scan-nogit"), rulesFile(rules));
    expect(r.code).toBe(1);
  });
});
