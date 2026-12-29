import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "123e4567-e89b-42d3-a456-426614174000";
const CHECK = join(import.meta.dir, "../../../scripts/e2e/hidden/ky-run.check.ts");

async function check(env: Record<string, string>) {
  const o = await exec({
    cmd: process.execPath,
    args: [CHECK],
    purpose: "ky hidden check test",
    // hygiene-allow real-deadline: kill limit for a short bun child.
    timeoutMs: 10_000,
    env: childEnv(tempDir("ky-home-"), env),
  });
  return o.exitCode;
}

function work(body?: string): string {
  const d = tempDir("ky-work-");
  if (body !== undefined) {
    mkdirSync(join(d, "source"));
    writeFileSync(join(d, "source", "run-url.ts"), body);
  }
  return d;
}

describe("ky hidden check", () => {
  test("a correct file passes", async () => {
    const good = "export const runUrl = (id: string): string => 'https://example.test/run/' + id;";
    expect(await check({ RUN_ID: ID, WORK_DIR: work(good) })).toBe(0);
  }, 15_000);

  test("every wrong input fails", async () => {
    const bad = "export const runUrl = (id: string): string => 'https://example.test/run' + id;";
    expect(await check({ RUN_ID: ID, WORK_DIR: work(bad) })).toBe(1);
    expect(await check({ RUN_ID: ID, WORK_DIR: work() })).toBe(1);
    expect(await check({ RUN_ID: ID, WORK_DIR: work("export const other = 1;") })).toBe(1);
    expect(await check({ WORK_DIR: work("export const runUrl = () => '';") })).toBe(1);
    expect(await check({ RUN_ID: ID })).toBe(1);
  }, 55_000);
});
