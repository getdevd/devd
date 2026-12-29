/** scripts/owner-scan.sh with the example rules: one placeholder value of each kind is stopped. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = resolve(import.meta.dir, "../../../scripts/owner-scan.sh");
const EXAMPLE = resolve(import.meta.dir, "../../../scripts/owner-scan.rules.example");

const kinds: Record<string, string> = {
  handle: "example-handle",
  email: "someone@example.invalid",
  name: "example-name",
  "VM name": "example-vm-7",
  "cloud project": "example-project-42",
  "tailnet name": ["example-host", "tail1a2b", "ts", "net"].join("."),
  "card id": "EXTEAM-123",
  "service name": "example-svc-worker",
  "host address": "api.example-host.invalid",
};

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

async function treeWith(content: string): Promise<string> {
  const dir = tempDir("owner-scan-kinds");
  await git(dir, "init", "-q");
  writeFileSync(join(dir, "f.txt"), `${content}\n`);
  await git(dir, "add", ".");
  return dir;
}

async function scan(cwd: string) {
  const r = await exec({
    cmd: "bash",
    args: [SCRIPT, "f.txt"],
    purpose: "run the owner scanner with the example rules",
    // hygiene-allow real-deadline: kill limit for a child that ends at once; it does not decide the result.
    timeoutMs: 5_000,
    cwd,
    env: childEnv(cwd, { OWNER_SCAN_RULES: EXAMPLE }),
  });
  return { code: r.exitCode, out: r.stdout };
}

describe("owner-scan example rules", () => {
  for (const [kind, value] of Object.entries(kinds)) {
    test(`stops a ${kind}`, async () => {
      const dir = await treeWith(`pre ${value} post`);
      const r = await scan(dir);
      expect(r.code).toBe(1);
      expect(r.out.trim().split("\n")).toEqual([`f.txt:1: ${value}`]);
    }, 20_000);
  }

  test("passes a clean file", async () => {
    const dir = await treeWith("nothing private here");
    const r = await scan(dir);
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
  }, 20_000);
});
