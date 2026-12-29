import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

function rig(version: number) {
  const home = tempDir("devd-source-guard-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.close();
  const raw = new Database(dbPath);
  if (version === 80) {
    const legacyHolds = MIGRATIONS.find((migration) => migration.version === 51);
    const legacyWaits = MIGRATIONS.find((migration) => migration.version === 80);
    if (!legacyHolds || !legacyWaits) throw new Error("missing historical migration");
    raw.run("DROP TABLE pmv_waits");
    raw.run(legacyHolds.sql);
    raw.run(legacyWaits.sql);
  }
  if (version < 83)
    raw.run(
      "ALTER TABLE worktrees DROP COLUMN clone_root; ALTER TABLE worktrees DROP COLUMN retained",
    );
  if (version < 82)
    raw.run(
      "ALTER TABLE sessions DROP COLUMN repo_key; ALTER TABLE sessions DROP COLUMN clone_root",
    );
  raw.run(`PRAGMA user_version = ${version}`);
  raw.close();
  return { home, dbPath };
}

const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const version = (path: string) => {
  const db = new Database(path, { readonly: true });
  const row = z
    .strictObject({ user_version: z.number() })
    .parse(db.query("PRAGMA user_version").get());
  db.close();
  return row.user_version;
};

function run(home: string, extra: Record<string, string> = {}) {
  return exec({
    cmd: process.execPath,
    args: ["src/cli/main.ts", "sessions", "--cached"],
    purpose: "run devd from source against a store",
    // hygiene-allow real-deadline: a kill limit for a child that ends in under a second; it never fires.
    timeoutMs: 20_000,
    env: childEnv(home, extra),
  });
}

describe("source run store guard", () => {
  test("refuses to migrate an older store and leaves it unchanged", async () => {
    const { home, dbPath } = rig(LATEST_SCHEMA_VERSION - 1);
    const before = hash(dbPath);
    const res = await run(home);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("DEVD_ALLOW_SOURCE_MIGRATION");
    expect(hash(dbPath)).toBe(before);
  });

  test("migrates an older store when the caller opts in", async () => {
    const { home, dbPath } = rig(LATEST_SCHEMA_VERSION - 1);
    const res = await run(home, { DEVD_ALLOW_SOURCE_MIGRATION: "1" });
    expect(res.exitCode).toBe(0);
    expect(version(dbPath)).toBe(LATEST_SCHEMA_VERSION);
  });

  test("opens a current-schema store without the opt-in and leaves it unchanged", async () => {
    const { home, dbPath } = rig(LATEST_SCHEMA_VERSION);
    const before = hash(dbPath);
    const res = await run(home);
    expect(res.exitCode).toBe(0);
    expect(hash(dbPath)).toBe(before);
  });
});
