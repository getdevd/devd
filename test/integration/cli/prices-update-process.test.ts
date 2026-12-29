/** `devd prices update` as a real process: a diff, a confirmation on stdin, and an append-only file. */
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Three runs, each with a 10 s deadline, plus 5 s of setup: 35 s.
const CHILD_MS = 10_000;
setDefaultTimeout(40_000);

async function update(home: string, file: string, answer: string, extra: string[] = []) {
  const r = await exec({
    cmd: process.execPath,
    args: [join(REPO_ROOT, "src", "cli", "main.ts"), "prices", "update", "--file", file, ...extra],
    purpose: "devd prices update in a test",
    timeoutMs: CHILD_MS,
    env: childEnv(home),
    stdin: answer,
  });
  return { out: r.stdout, err: r.stderr, code: r.exitCode };
}

test("update shows a diff, appends on y and leaves old rows byte-equal", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const first = join(home, "first.json");
  const second = join(home, "second.json");
  const row = {
    provider: "openai",
    model: "gpt-x",
    input: 1,
    cache_write: 1,
    cache_read: 0.1,
    output: 4,
  };
  writeFileSync(first, JSON.stringify([row]));
  const a = await update(home, first, "y\n", ["--from", "2026-06-01", "--source", "owner list"]);
  expect(a.code).toBe(0);
  expect(a.out).toContain("+ openai/gpt-x from 2026-06-01");
  const pricesFile = join(home, ".devd", "prices.json");
  const before = readFileSync(pricesFile, "utf8");
  const oldLine = before.split("\n").find((l) => l.includes("gpt-x")) ?? "";
  writeFileSync(second, JSON.stringify([{ ...row, input: 2 }]));
  const b = await update(home, second, "y\n", ["--from", "2026-07-01", "--source", "owner list 2"]);
  expect(b.code).toBe(0);
  expect(b.out).toContain("~ openai/gpt-x from 2026-07-01: in 1 /");
  expect(b.out).toContain("-> in 2 /");
  const after = readFileSync(pricesFile, "utf8");
  expect(oldLine).toContain("gpt-x");
  // Everything the file held before is still there, byte for byte, up to its closing line.
  expect(after.startsWith(before.slice(0, before.lastIndexOf("\n]}")))).toBe(true);
  const rows = JSON.parse(after).rows;
  expect(
    rows.map((r: { effective_from: string; source: string }) => [r.effective_from, r.source]),
  ).toEqual([
    ["2026-06-01", "owner list"],
    ["2026-07-01", "owner list 2"],
  ]);
  const c = await update(home, second, "n\n", ["--from", "2026-08-01"]);
  expect(c.code).not.toBe(0);
  expect(readFileSync(pricesFile, "utf8")).toBe(after);
});
