import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const fixture = resolve(import.meta.dir, "../../fixtures/lasting-temp-dir.fixture.ts");

/** Runs the fixture with its own temp root; returns its exit code and the directory it made. */
async function runFixture(root: string, how: string, prefix = "devd-mutate-") {
  const out = await exec({
    cmd: process.execPath,
    args: [fixture, how, prefix],
    env: childEnv(root, { TMPDIR: root }),
    purpose: "test: a lasting temp directory in a child process",
    // hygiene-allow real-deadline: bounds a real child that ends at once.
    timeoutMs: 4000,
  });
  return { code: out.exitCode, dir: out.stdout.trim() };
}

describe("lastingTempDir", () => {
  test("a child ended by SIGTERM leaves no directory", async () => {
    const root = tempDir("devd-lasting-");
    const { code, dir } = await runFixture(root, "term");
    // 143 is the SIGTERM handler's own exit; the fixture's fallback exits 7.
    expect(code).toBe(143);
    expect(dir.startsWith(root)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  test("a child that ends normally leaves no directory", async () => {
    const root = tempDir("devd-lasting-");
    const { code, dir } = await runFixture(root, "exit");
    expect(code).toBe(0);
    expect(dir.startsWith(root)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  test("a devd-mutate- directory over an hour old is swept and a fresh one stays", async () => {
    const root = tempDir("devd-lasting-");
    const old = join(root, "devd-mutate-old");
    const fresh = join(root, "devd-mutate-fresh");
    mkdirSync(old);
    mkdirSync(fresh);
    const twoHoursAgo = new Date(Date.UTC(2020, 0, 1));
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    await runFixture(root, "exit");
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test("an old file with the swept prefix is not removed", async () => {
    const root = tempDir("devd-lasting-");
    const file = join(root, "devd-mutate-report");
    writeFileSync(file, "keep");
    utimesSync(file, new Date(Date.UTC(2020, 0, 1)), new Date(Date.UTC(2020, 0, 1)));
    await runFixture(root, "exit");
    expect(existsSync(file)).toBe(true);
  });

  test("another prefix is never swept", async () => {
    const root = tempDir("devd-lasting-");
    const other = join(root, "devd-other-old");
    mkdirSync(other);
    utimesSync(other, new Date(Date.UTC(2020, 0, 1)), new Date(Date.UTC(2020, 0, 1)));
    await runFixture(root, "exit", "devd-other-");
    expect(existsSync(other)).toBe(true);
  });
});
