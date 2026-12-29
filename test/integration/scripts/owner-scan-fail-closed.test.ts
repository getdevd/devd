/** scripts/owner-scan.sh fails closed: a hit, no rule, a refused rule and a macOS grep all exit 1. */
import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const SCRIPT = join(ROOT, "scripts/owner-scan.sh");
const RULE = "zzfailclosed(marker)";
const VALUE = "zzfailclosedmarker";

async function cmd(cwd: string, c: string, args: string[], env: Record<string, string> = {}) {
  const r = await exec({
    cmd: c,
    args,
    purpose: "build or scan a fixture tree",
    // hygiene-allow real-deadline: kill limit for a child that ends at once; it does not decide the result.
    timeoutMs: 5_000,
    cwd,
    env: childEnv(cwd, env),
  });
  return { code: r.exitCode, out: r.stdout, err: r.stderr };
}

async function tree(content: string): Promise<string> {
  const dir = tempDir("owner-scan-closed");
  for (const a of [
    ["init", "-q"],
    ["config", "user.email", "t@example.invalid"],
    ["config", "user.name", "t"],
  ]) {
    await cmd(dir, "git", a);
  }
  writeFileSync(join(dir, "a.txt"), content);
  await cmd(dir, "git", ["add", "."]);
  return dir;
}

function rulesFile(text: string): string {
  const p = join(tempDir("owner-scan-closed-rules"), "rules");
  writeFileSync(p, text);
  return p;
}

const scan = (dir: string, rules: string, env: Record<string, string> = {}) =>
  cmd(dir, "bash", [SCRIPT], { OWNER_SCAN_RULES: rules, ...env });

/** A grep first on PATH that drops the letter Z from a short option group, as on macOS. */
function macGrepPath(): string {
  const bin = tempDir("owner-scan-mac-grep");
  const real = Bun.which("grep") ?? "/usr/bin/grep";
  writeFileSync(
    join(bin, "grep"),
    `#!/usr/bin/env bash
args=()
for a in "$@"; do
  case "$a" in
    --*) args+=("$a") ;;
    -[A-Za-z]*) args+=("\${a//Z/}") ;;
    *) args+=("$a") ;;
  esac
done
exec ${real} "\${args[@]}"
`,
  );
  chmodSync(join(bin, "grep"), 0o755);
  return withPath(bin);
}

describe("owner-scan fails closed", () => {
  test("a hit with no path argument exits 1 and prints file:line: match", async () => {
    const dir = await tree(`x\nsee ${VALUE}\n`);
    const r = await scan(dir, rulesFile(`${RULE}\n`));
    expect(r.code).toBe(1);
    expect(r.out).toBe(`a.txt:2: ${VALUE}\n`);
  }, 35_000);

  test("a clean tree exits 0 and prints nothing", async () => {
    const dir = await tree("clean\n");
    const r = await scan(dir, rulesFile(`${RULE}\n`));
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
  }, 35_000);

  test("an empty rules file, and one with only blank and comment lines, exit 1", async () => {
    const dir = await tree(`${VALUE}\n`);
    for (const text of ["", "\n  \n# note\n"]) {
      const r = await scan(dir, rulesFile(text));
      expect(r.code).toBe(1);
      expect(r.err).toContain("no rule");
      expect(r.out).toBe("");
    }
  }, 35_000);

  test("a rule that grep refuses exits 1 with a message", async () => {
    const dir = await tree("clean\n");
    const r = await scan(dir, rulesFile("zz(unclosed\n"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("refused");
    expect(r.out).toBe("");
  }, 35_000);

  test("a grep that drops Z from a short option group still reports the hit", async () => {
    const dir = await tree(`see ${VALUE}\n`);
    const r = await scan(dir, rulesFile(`${RULE}\n`), { PATH: macGrepPath() });
    expect(r.code).toBe(1);
    expect(r.out).toBe(`a.txt:1: ${VALUE}\n`);
  }, 35_000);

  test("no proof-*.txt file is tracked at the root", async () => {
    const r = await cmd(ROOT, "git", ["ls-files", "--", "proof-*.txt"]);
    expect(r.code).toBe(0);
    expect(r.out.split("\n").filter((l) => !l.includes("/") && l !== "")).toEqual([]);
  }, 35_000);
});
