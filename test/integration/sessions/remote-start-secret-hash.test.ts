import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { setup } from "../../helpers/worker-setup.ts";

// The worker start makes git children, each killed at its 60 s deadline.
setDefaultTimeout(4 * 12 * 60_000 + 30_000);

// A start makes at most 5 git children for its worktree; the longest test makes 3 starts.
const GIT_MS = 150;
const GIT_CHAIN_MS = 5 * 3 * GIT_MS;
/** Records the deadline of every child that run() starts. */
class RecordingClock extends SupervisedClock {
  readonly timers: number[] = [];

  override timer(ms: number, fn: () => void) {
    this.timers.push(ms);
    return super.timer(ms, fn);
  }
}

const CARD = LinearId.parse("A-1");
const SSH = { host: "vm-1", user: "dev", key: "/home/u/.ssh/id_ed25519" };
const hashOf = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const STARTED = {
  result: "started",
  session_id: "11111111-1111-4111-8111-111111111111",
  name: "eng:A-1",
  handle: "h1",
  cwd: "/r/a/.devd/worktrees/A-1",
  branch: "devd/A-1",
  secret_hash: "a".repeat(64),
};

/** What the client makes of one worker stdout line. */
async function parsed(reply: object) {
  const transport = sequencedTransport([ran(0, `${JSON.stringify(reply)}\n`)]);
  const req = {
    attempt: STARTED.session_id,
    card: CARD,
    project: "p1",
    repo_path: "/r/a",
    brief: "b",
    card_text: { connection: "one", title: "T", description: "D" },
  };
  return await workerClient(transport).start("a", req);
}

/** One remote start: HQ spawn over a transport that runs the worker CLI in this process. */
async function remoteStart() {
  const w = await setup({ worktreeGitTimeoutMs: GIT_MS });
  const calls: string[] = [];
  const transport: Transport = {
    async exec(_machine, argv, opts) {
      calls.push(argv.join(" "));
      const res = await w.cli(argv.slice(1), opts.stdin ?? "");
      return ran(res.code, res.out, res.err);
    },
  };
  const clock = new SupervisedClock(0);
  const dbPath = join(tempDir(), "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const logger = new MemoryLogger(clock);
  const deps: SpawnDeps = {
    store,
    runner: new FakeSessionRunner(async () => {
      throw new Error("no devd call is expected");
    }),
    clock,
    logger,
    lockDir: tempDir(),
    rolesDir: tempDir(),
    machines: { a: { slots: 1, ssh: SSH, repos: { p1: [w.repo.dir] } } },
    transport,
    worker: workerClient(transport),
  };
  const res = await spawnSession(
    {
      target: { role: "engineer", card: CARD },
      prompt: undefined,
      makeBrief: async () => {
        store.saveCardText({
          card_id: CARD,
          connection: "one",
          title: "Greet the user",
          description: "Say hello.",
          saved_at: clock.now(),
        });
        return "Card A-1: Greet the user\n\nSay hello.";
      },
      cwd: "/hq/repo",
      env: {},
      sessionId: w.request().attempt,
      repo: "/hq/repo",
      project: "p1",
    },
    deps,
  );
  return { w, res, store, dbPath, logger, calls, sessionId: w.request().attempt };
}

describe("remote start: the secret hash", () => {
  test("the start reply schema requires a sha256 hex secret_hash", async () => {
    const good = await parsed(STARTED);
    expect(good.ok).toBe(true);
    const { secret_hash: _dropped, ...without } = STARTED;
    for (const bad of [
      without,
      { ...STARTED, secret_hash: "not-a-hash" },
      { ...STARTED, secret_hash: "" },
    ]) {
      const res = await parsed(bad);
      expect(res.ok).toBe(false);
    }
  });

  test("HQ stores the hash of the secret the remote session got, and never the secret", async () => {
    const r = await remoteStart();
    expect(r.res.ok).toBe(true);
    expect(r.w.fake.specs).toHaveLength(1);
    const secret = r.w.fake.specs[0]?.secret ?? "";
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(r.store.getSession(r.sessionId)).toMatchObject({ machine: "a", runtime: "remote" });
    expect(r.store.sessionSecretHash(r.sessionId)).toBe(hashOf(secret));

    // Absent from the reply the worker printed, the worker's log, HQ's log and every HQ column.
    expect(r.calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(r.logger.lines)).not.toContain(secret);
    // The worker's own files, its log among them, hold no secret either.
    for (const file of new Bun.Glob("**/*").scanSync({
      cwd: r.w.home,
      dot: true,
      onlyFiles: true,
    })) {
      expect(readFileSync(join(r.w.home, file)).toString("latin1")).not.toContain(secret);
    }
    r.store.close();
    const db = new Database(r.dbPath, { readonly: true });
    let rows = 0;
    const tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all();
    for (const { name } of tables) {
      for (const row of db.query(`SELECT * FROM "${name}"`).all()) {
        rows++;
        expect(JSON.stringify(row)).not.toContain(secret);
      }
    }
    expect(rows).toBeGreaterThan(0);
    db.close();
  });

  test("the worker's reply carries the hash and not the secret", async () => {
    const w = await setup({ worktreeGitTimeoutMs: GIT_MS });
    const res = await w.start();
    const secret = w.fake.specs[0]?.secret ?? "";
    expect(secret).not.toBe("");
    const reply = JSON.parse(res.out);
    expect(reply.secret_hash).toBe(hashOf(secret));
    expect(res.out).not.toContain(secret);
    expect(res.err).not.toContain(secret);
  });
});

describe("a start cut off after the launch", () => {
  test("the repeat reports the hash of the secret the running unit holds", async () => {
    const w = await setup({ worktreeGitTimeoutMs: GIT_MS });
    const lost = await w.fake.start({
      target: { role: "engineer", card: CARD },
      cwd: w.worktree("A-1"),
      rolePromptFile: join(w.home, "role.md"),
      firstMessage: "go",
      sessionId: w.request().attempt,
      secret: "cut-off-secret",
      env: {},
      tools: { mcpServers: {}, allowedTools: [] },
    });
    expect(lost.ok).toBe(true);
    // The first call recorded its hash before the launch, then died before the row.
    w.inStore((st) =>
      st.appendEvent("session.secret-hash", {
        session: w.request().attempt,
        hash: hashOf("cut-off-secret"),
      }),
    );
    const res = await w.start();
    expect(JSON.parse(res.out)).toMatchObject({
      result: "already-running",
      secret_hash: hashOf("cut-off-secret"),
    });
  });
});

describe("a start cut off twice", () => {
  test("the second repeat still reports the hash of the first launch", async () => {
    const w = await setup({ worktreeGitTimeoutMs: GIT_MS });
    const id = w.request().attempt;
    const lost = await w.fake.start({
      target: { role: "engineer", card: CARD },
      cwd: w.worktree("A-1"),
      rolePromptFile: join(w.home, "role.md"),
      firstMessage: "go",
      sessionId: id,
      secret: "first-launch-secret",
      env: {},
      tools: { mcpServers: {}, allowedTools: [] },
    });
    expect(lost.ok).toBe(true);
    w.inStore((st) =>
      st.appendEvent("session.secret-hash", { session: id, hash: hashOf("first-launch-secret") }),
    );
    for (const _ of [1, 2]) {
      const res = await w.start();
      expect(JSON.parse(res.out).secret_hash).toBe(hashOf("first-launch-secret"));
      // The repeat died before its row was written.
      w.inStore((st) => st.deleteSession(id));
    }
  });
});

describe("the deadlines of this file", () => {
  test("the longest chain of git deadlines is below the file's budget", () => {
    const manifest: { file: string; budget_s: number }[] = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "manifest.json"), "utf8"),
    );
    const budget = manifest.find((m) => m.file === "sessions/remote-start-secret-hash.test.ts");
    expect(budget).toBeDefined();
    expect(GIT_CHAIN_MS).toBeLessThan((budget?.budget_s ?? 0) * 1000);
  });

  test("the worktree git commands get 60 s unless a caller sets one", async () => {
    const mod = await import("../../../src/sessions/worktree.ts").catch(() => null);
    expect(mod?.cardWorktree).toBeDefined();
    const deadlines = async (over: { worktreeGitTimeoutMs?: number }, card: string) => {
      const repo = await GitRepo.create({ "README.md": "one\n" });
      const clock = new RecordingClock(0);
      // The first git child is frozen as it starts, so it cannot exit before its deadline is
      // read. The timers are read while it is frozen; then it is killed and reaped by the run.
      let seen: readonly number[] | undefined;
      const signals: { pid: number; signal: "SIGSTOP" | "SIGKILL" }[] = [];
      const signalOnce = (pid: number, signal: "SIGSTOP" | "SIGKILL") => {
        signals.push({ pid, signal });
        process.kill(pid, signal);
      };
      let first = true;
      const abort = new AbortController();
      await mod?.cardWorktree(repo.dir, LinearId.parse(card), {
        clock,
        logger: new MemoryLogger(clock),
        signal: abort.signal,
        onSpawn: (pid) => {
          // Only the first git child is acted on; the flag is set synchronously.
          if (!first) return;
          first = false;
          signalOnce(pid, "SIGSTOP");
          // `run` arms its deadline right after this hook returns, before its first await.
          queueMicrotask(() => {
            seen = [...clock.timers];
            signalOnce(pid, "SIGKILL");
            abort.abort();
          });
        },
        ...over,
      });
      // One SIGSTOP and one SIGKILL in this run, both for the same pid.
      expect(signals.map((x) => x.signal)).toEqual(["SIGSTOP", "SIGKILL"]);
      expect(signals[0]?.pid).toBe(signals[1]?.pid);
      return seen;
    };
    const defaults = await deadlines({}, "A-1");
    expect(defaults).toEqual([60_000]);
    const set = await deadlines({ worktreeGitTimeoutMs: GIT_MS }, "A-2");
    expect(set).toEqual([GIT_MS]);
  });
});
