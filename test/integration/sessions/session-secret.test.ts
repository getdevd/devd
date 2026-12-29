import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { asUnitRuns } from "../../helpers/systemd.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CHILD_MS = 10_000;
const SECRET_VARIABLE = "DEVD_SESSION_SECRET";

const exited = (stdout: string): Result<RunOutput, never> =>
  ok({
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 1,
  });

/** One start of an EM session through the production spawn path and the real Claude runner. */
async function spawnOnce(store: Store, dir: string, clock: FakeClock, logger: MemoryLogger) {
  const mod = await import("../../../src/sessions/spawn.ts");
  /** What the unit gets: the argv, its environment, and the secret the loader puts in the process env. */
  const seen: {
    args: string[];
    unitEnv: Record<string, string>;
    processSecret: string;
    fileLeft: boolean;
  } = {
    args: [],
    unitEnv: {},
    processSecret: "",
    fileLeft: true,
  };
  const fakeExec = async (req: RunRequest): Promise<Result<RunOutput, never>> => {
    if (req.cmd === "systemd-run") {
      const args = req.args ?? [];
      seen.args = args;
      // The unit stores the variables named with --setenv, with their values.
      args.forEach((a, i) => {
        if (a === "--setenv") seen.unitEnv[args[i + 1] ?? ""] = req.env?.[args[i + 1] ?? ""] ?? "";
      });
      // Run the command the unit runs, with claude replaced by a print of the variable.
      const tmuxEnd = args.indexOf("--", args.indexOf("new-session"));
      const command = asUnitRuns(args.slice(tmuxEnd + 1));
      const probe = [...command.slice(0, command.indexOf("claude")), "printenv", SECRET_VARIABLE];
      const [cmd = "", ...rest] = probe;
      const out = await exec({
        cmd,
        args: rest,
        env: childEnv(dir),
        purpose: "test: read the secret the unit command sets",
        timeoutMs: CHILD_MS,
      });
      seen.processSecret = out.stdout.trim();
      const file = args[args.indexOf("devd-secret") + 1];
      seen.fileLeft = file === undefined || existsSync(file);
    }
    return exited("active\n");
  };
  const runner = createClaudeRunner({
    clock,
    logger,
    lockDir: join(dir, "locks"),
    model: "claude-opus-5-5",
    env: { HOME: dir },
    exec: fakeExec,
  });
  const res = await mod.startHere(
    { target: { role: "em" }, prompt: undefined, cwd: dir, env: { HOME: dir }, repo: null },
    {
      store,
      runner,
      clock,
      logger,
      lockDir: join(dir, "locks"),
      rolesDir: join(dir, "roles"),
    },
    null,
  );
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error("the start failed");
  return { sessionId: res.value.sessionId, seen };
}

function openStore(dir: string, clock: FakeClock): Store {
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

const hashOf = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

describe("a session's own secret", () => {
  test("the stored hash is the hash of the secret in the session's process env", async () => {
    const dir = tempDir("devd-secret-");
    const clock = new FakeClock(5_000);
    const store = openStore(dir, clock);
    const { sessionId, seen } = await spawnOnce(store, dir, clock, new MemoryLogger(clock));
    expect(seen.processSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(store.sessionSecretHash(sessionId)).toBe(hashOf(seen.processSecret));
    // The unit command read the file and removed it.
    expect(seen.fileLeft).toBe(false);
  });

  test("the raw secret is in no column of any row", async () => {
    const dir = tempDir("devd-secret-");
    const clock = new FakeClock(5_000);
    const store = openStore(dir, clock);
    const { seen } = await spawnOnce(store, dir, clock, new MemoryLogger(clock));
    expect(seen.processSecret).not.toBe("");
    store.close();
    const db = new Database(join(dir, "devd.db"), { readonly: true });
    const tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all();
    let rows = 0;
    for (const { name } of tables) {
      for (const row of db.query(`SELECT * FROM "${name}"`).all()) {
        rows++;
        expect(JSON.stringify(row)).not.toContain(seen.processSecret);
      }
    }
    expect(rows).toBeGreaterThan(0);
    const hashes = db
      .query<{ secret_hash: string | null }, []>("SELECT secret_hash FROM sessions")
      .all();
    expect(hashes.map((h) => (h.secret_hash ?? "").length)).toEqual([64]);
  });

  test("the unit env text, the argv and the log hold no raw secret", async () => {
    const dir = tempDir("devd-secret-");
    const clock = new FakeClock(5_000);
    const logger = new MemoryLogger(clock);
    const store = openStore(dir, clock);
    const { seen } = await spawnOnce(store, dir, clock, logger);
    const secret = seen.processSecret;
    expect(secret).not.toBe("");
    const unitText = Object.entries(seen.unitEnv)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    expect(unitText).toContain("DEVD_SESSION_ID=");
    expect(unitText).not.toContain(secret);
    expect(unitText).not.toContain("DEVD_SESSION_SECRET");
    expect(seen.args.join(" ")).not.toContain(secret);
    expect(JSON.stringify(logger.lines)).not.toContain(secret);
  });

  test("two sessions started in a row get different secrets and hashes", async () => {
    const clock = new FakeClock(5_000);
    const started: { secret: string; id: string; store: Store }[] = [];
    // A session name is unique in a store, so each start has a store of its own.
    for (const _ of [1, 2]) {
      const dir = tempDir("devd-secret-");
      const store = openStore(dir, clock);
      const one = await spawnOnce(store, dir, clock, new MemoryLogger(clock));
      started.push({ secret: one.seen.processSecret, id: one.sessionId, store });
    }
    expect(started[0]?.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(started[0]?.secret).not.toBe(started[1]?.secret);
    const [a, b] = started.map((s) => s.store.sessionSecretHash(s.id));
    expect(a).not.toBe(b);
  });

  test("a store from before the migration opens, keeps its sessions and holds a NULL hash", () => {
    const dir = tempDir("devd-secret-");
    const path = join(dir, "devd.db");
    const clock = new FakeClock(5_000);
    openStore(dir, clock).close();
    const db = new Database(path);
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all();
    expect(columns.map((c) => c.name)).toContain("secret_hash");
    db.run("ALTER TABLE sessions DROP COLUMN secret_hash");
    const legacyHolds = MIGRATIONS.find((migration) => migration.version === 51);
    if (!legacyHolds) throw new Error("missing schema 51 migration");
    db.run(legacyHolds.sql);
    db.run("ALTER TABLE sessions DROP COLUMN repo_key");
    db.run("ALTER TABLE sessions DROP COLUMN clone_root");
    db.run("ALTER TABLE worktrees DROP COLUMN clone_root");
    db.run("ALTER TABLE worktrees DROP COLUMN retained");
    db.run("PRAGMA user_version = 58");
    db.run(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
        cwd, status, started_at)
       VALUES ('old-1', 'em', 'em', NULL, NULL, 'hq', 'claude', 'devd-session-old-1', '/w',
        'running', 1)`,
    );
    db.close();
    const store = openStore(dir, clock);
    expect(store.schemaVersion()).toBeGreaterThanOrEqual(59);
    expect(store.getSession("old-1")?.name).toBe("em");
    expect(typeof store.sessionSecretHash).toBe("function");
    expect(store.sessionSecretHash("old-1")).toBeNull();
  });
});
