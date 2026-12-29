import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "123e4567-e89b-42d3-a456-426614174000";
const CHECK = join(import.meta.dir, "../../../scripts/e2e/hidden/click-run.check.ts");
const GOOD = 'def run_url(run_id: str) -> str:\n    return "https://example.test/run/" + run_id\n';

async function check(env: Record<string, string>) {
  const o = await exec({
    cmd: process.execPath,
    args: [CHECK],
    purpose: "click hidden check test",
    // hygiene-allow real-deadline: kill limit for a short bun child.
    timeoutMs: 10_000,
    env: childEnv(tempDir("click-home-"), env),
  });
  return o.exitCode;
}

function work(body?: string): string {
  const d = tempDir("click-work-");
  if (body !== undefined) {
    mkdirSync(join(d, "src", "click"), { recursive: true });
    writeFileSync(join(d, "src", "click", "run_url.py"), body);
  }
  return d;
}

describe("click hidden check", () => {
  test("python3 is on PATH", () => {
    if (!Bun.which("python3")) throw new Error("python3 is required");
  });

  test("a correct file passes", async () => {
    expect(await check({ RUN_ID: ID, WORK_DIR: work(GOOD) })).toBe(0);
  }, 15_000);

  test("every wrong input fails", async () => {
    expect(await check({ RUN_ID: ID, WORK_DIR: work(GOOD.replace("/run/", "/runs/")) })).toBe(1);
    expect(await check({ RUN_ID: ID, WORK_DIR: work() })).toBe(1);
    expect(await check({ RUN_ID: ID, WORK_DIR: work("x = 1\n") })).toBe(1);
    expect(await check({ WORK_DIR: work(GOOD) })).toBe(1);
    expect(await check({ RUN_ID: ID })).toBe(1);
  }, 55_000);
});
