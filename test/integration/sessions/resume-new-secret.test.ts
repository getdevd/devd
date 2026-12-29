import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { type RunOutput, type RunRequest, run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { type LifecycleDeps, recoverFor, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { createRelocator } from "../../../src/sessions/relocate.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import type { SessionRunnerFactory } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { CHILD_START_HEADROOM_MS } from "../../helpers/budget.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { asUnitRuns } from "../../helpers/systemd.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { A, ENV, setup } from "../../helpers/worker-setup.ts";

// A relocate start makes at most 6 git children and one worker start; the git deadline is 150 ms.
setDefaultTimeout(30_000);
const GIT_MS = 150;

const OLD_SECRET = "0".repeat(64);
const OLD_HASH = hashSessionSecret(OLD_SECRET);
const SSH = { host: "vm-1", user: "dev", key: "/home/u/.ssh/id_ed25519" };

const SECRET_VARIABLE = "DEVD_SESSION_SECRET";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
/** The deadline of each child the tests start; none of them reaches it. */
const CHILD_MS = CHILD_START_HEADROOM_MS;

const exited = (stdout: string, exitCode = 0, stderr = ""): Result<RunOutput, never> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr,
    truncated: false,
    durationMs: 1,
  });

/**
 * The production Claude runner over a fake systemd-run. The unit's own command runs, with
 * `claude` replaced by a print of the variable, so `secrets` holds what each launched
 * process has in its env.
 */
function launched(dir: string) {
  const seen: {
    secrets: string[];
    failLaunch: boolean;
    fileLeft: boolean[];
    running: boolean;
    /** Like systemd-run: a launch of a unit that is still active fails. */
    refuseRunning: boolean;
    /** The unit starts, then the launch reports a failure (for example a timeout). */
    failAfterStart: boolean;
  } = {
    failAfterStart: false,
    secrets: [],
    failLaunch: false,
    refuseRunning: false,
    fileLeft: [],
    running: false,
  };
  const systemctl = (args: readonly string[]) => {
    if (args.includes("stop")) seen.running = false;
    if (!args.includes("is-active")) return exited("");
    return seen.running ? exited("active\n") : exited("inactive\n", 3);
  };
  const fakeExec = async (req: RunRequest): Promise<Result<RunOutput, never>> => {
    if (req.cmd === "systemctl") return systemctl(req.args ?? []);
    if (req.cmd !== "systemd-run") return exited("active\n");
    if (seen.failLaunch) return exited("", 1, "unit could not start");
    if (seen.refuseRunning && seen.running) return exited("", 1, "unit already exists");
    const args = req.args ?? [];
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
    seen.secrets.push(out.stdout.trim());
    const file = args[args.indexOf("devd-secret") + 1];
    seen.fileLeft.push(file === undefined || existsSync(file));
    seen.running = true;
    if (seen.failAfterStart) return exited("", 1, "timed out after the unit started");
    return exited("active\n");
  };
  // An empty process directory: macOS has no /proc, and the host's processes are not this
  // test's, so a stop lists none.
  const procDir = join(dir, "proc");
  mkdirSync(procDir, { recursive: true });
  const factory: SessionRunnerFactory = (deps) =>
    createClaudeRunner({ ...deps, env: { HOME: join(dir, "home") }, exec: fakeExec, procDir });
  return { seen, factory };
}

function hq() {
  const clock = new FakeClock(10_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const dir = tempDir();
  const { seen, factory } = launched(dir);
  const logger = new MemoryLogger(clock);
  const runner = factory({
    clock,
    logger,
    lockDir: join(dir, "locks"),
    model: "claude-opus-5-5",
    env: {},
  });
  const deps: LifecycleDeps = {
    store,
    runner,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  insertOpen(store, {
    session_id: A,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: 1,
    secret_hash: OLD_HASH,
  });
  store.recordSessionExit(A, null);
  return { store, seen, logger, deps, env: { HOME: dir } };
}

/** Every value in every table of a store file, as text. */
function dump(store: Store, path: string): string {
  store.close();
  const db = new Database(path, { readonly: true });
  const rows: unknown[] = [];
  for (const { name } of db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all())
    rows.push(...db.query(`SELECT * FROM "${name}"`).all());
  db.close();
  return JSON.stringify(rows);
}

describe("a local resume", () => {
  test("replaces the hash with the hash of the new secret", async () => {
    const r = hq();
    const res = await resumeSession({ session: A, message: undefined, env: r.env }, r.deps);
    expect(JSON.stringify(res)).toContain('"ok":true');
    const secret = r.seen.secrets[0] ?? "";
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const hash = r.store.sessionSecretHash(A);
    expect(hash).toBe(hashSessionSecret(secret));
    expect(hash).not.toBe(OLD_HASH);
    expect(hashSessionSecret(OLD_SECRET)).not.toBe(hash);
    expect(r.seen.fileLeft).toEqual([false]);
    expect(JSON.stringify(r.logger.lines)).not.toContain(secret);
  });

  test("an automatic resume for a message also replaces the hash", async () => {
    const r = hq();
    r.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p1",
      to: "eng:A-1",
      text: "go on",
    });
    const warnings = await recoverFor("eng:A-1", r.deps, r.env);
    expect(warnings.join("\n")).not.toContain("not resumed");
    const secret = r.seen.secrets[0] ?? "";
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(r.store.sessionSecretHash(A)).toBe(hashSessionSecret(secret));
    expect(r.store.sessionSecretHash(A)).not.toBe(OLD_HASH);
  });

  test("a failed resume keeps the old hash", async () => {
    const r = hq();
    r.seen.failLaunch = true;
    const res = await resumeSession({ session: A, message: undefined, env: r.env }, r.deps);
    expect(res.ok).toBe(false);
    expect(r.store.sessionSecretHash(A)).toBe(OLD_HASH);
  });
});

/** HQ lifecycle deps whose machine "a" is the worker CLI, run in this process. */
async function worker() {
  /** How many resume replies the transport loses after the worker has done its work. */
  const lose = { replies: 0 };
  const unitDir = tempDir();
  const { seen, factory } = launched(unitDir);
  const w = await setup({ worktreeGitTimeoutMs: GIT_MS, runner: factory });
  const transport: Transport = {
    async exec(_machine, argv, opts) {
      if (argv[0] === "devd") {
        const res = await w.cli(argv.slice(1), opts.stdin ?? "");
        if (argv[2] === "resume" && lose.replies > 0) {
          lose.replies -= 1;
          return ran(255, "", "ssh: connection lost");
        }
        return ran(res.code, res.out, res.err);
      }
      // Any other remote command, such as `test -d`, runs on this host.
      // The card branch is not on an origin here: its check passes and the worktree starts from HEAD.
      if (argv.includes("ls-remote") || argv.includes("fetch")) return ran(0, "", "");
      const mapped = argv.map((a) => (a === "origin/devd/A-1" ? "HEAD" : a));
      const done = await run(
        {
          cmd: mapped[0] ?? "true",
          args: mapped.slice(1),
          purpose: "test: a remote command on this host",
          // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
          timeoutMs: CHILD_MS,
          env: childEnv(w.home, ENV),
        },
        { clock: new SupervisedClock(0), logger: new MemoryLogger(new FakeClock(0)) },
      );
      if (!done.ok) throw new Error("the remote command did not run");
      return ran(done.value.exitCode ?? 1, done.value.stdout, done.value.stderr);
    },
  };
  const client = workerClient(transport);
  const clock = new FakeClock(10_000);
  const dbPath = join(tempDir(), "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const logger = new MemoryLogger(clock);
  const real = gitRunner({ clock, logger, env: ENV });
  const hqRunner = factory({
    clock,
    logger,
    lockDir: join(tempDir(), "locks"),
    model: "claude-opus-5-5",
    env: {},
  });
  const machines: NonNullable<Config["machines"]> = {
    a: { slots: 2, ssh: SSH, repos: { p1: [w.repo.dir] } },
    full: { slots: 1, ssh: SSH, repos: { p1: ["/r/full"] } },
  };
  const relocator = createRelocator({
    machines,
    transport,
    worker: client,
    // The card branch is not on an origin here; the worktree starts from HEAD.
    git: (req) =>
      req.args[0] === "ls-remote"
        ? Promise.resolve(ok({ exitCode: 0, stdout: "", stderr: "" }))
        : real({ ...req, args: req.args.map((a) => (a === "origin/devd/A-1" ? "HEAD" : a)) }),
    version: "1",
    cardText: () => ok({ connection: "one", title: "T", description: "D" }),
  });
  const deps: LifecycleDeps = {
    store,
    runner: hqRunner,
    runnerFor: (machine) => runnerFor(machine, client, hqRunner),
    machines,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    relocate: {
      ...relocator,
      reachable: async () => new Set(["a"]),
      oldWork: async () => [],
    },
  };
  return { w, seen, store, dbPath, logger, deps, clock, lose };
}

function addRow(store: Store, machine: string, cwd: string, hash: string) {
  insertOpen(store, {
    session_id: A,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine,
    runtime: "remote",
    handle: "h",
    cwd,
    status: "running",
    started_at: 1,
    secret_hash: hash,
  });
  store.recordSessionExit(A, null);
}

describe("a resume on a worker", () => {
  test("HQ stores the hash of the secret the worker gave the process, and never the secret", async () => {
    const r = await worker();
    expect((await r.w.start()).code).toBe(0);
    await r.w.cli(["worker", "stop"], JSON.stringify({ session_id: A }));
    addRow(r.store, "a", r.w.worktree("A-1"), OLD_HASH);
    const res = await resumeSession({ session: A, message: "again", env: {} }, r.deps);
    expect(res.ok).toBe(true);
    expect(r.seen.secrets).toHaveLength(2);
    const secret = r.seen.secrets[1] ?? "";
    expect(secret).not.toBe(r.seen.secrets[0]);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const hash = r.store.sessionSecretHash(A);
    expect(hash).toBe(hashSessionSecret(secret));
    expect(hash).not.toBe(OLD_HASH);
    expect(r.w.inStore((s) => s.sessionSecretHash(A))).toBe(hash);
    expect(JSON.stringify(r.logger.lines)).not.toContain(secret);
    expect(dump(r.store, r.dbPath)).not.toContain(secret);
    for (const file of new Bun.Glob("**/*").scanSync({
      cwd: r.w.home,
      dot: true,
      onlyFiles: true,
    }))
      expect(readFileSync(join(r.w.home, file)).toString("latin1")).not.toContain(secret);
  });

  test("a resume that fails on the worker keeps the old hash", async () => {
    const r = await worker();
    expect((await r.w.start()).code).toBe(0);
    await r.w.cli(["worker", "stop"], JSON.stringify({ session_id: A }));
    addRow(r.store, "a", r.w.worktree("A-1"), OLD_HASH);
    r.seen.failLaunch = true;
    const res = await resumeSession({ session: A, message: "again", env: {} }, r.deps);
    expect(res.ok).toBe(false);
    expect(r.store.sessionSecretHash(A)).toBe(OLD_HASH);
  });
});

describe("a resume that fails after the process started", () => {
  test("a local resume keeps the hash of the secret the live process got", async () => {
    const r = hq();
    r.seen.failAfterStart = true;
    const res = await resumeSession({ session: A, message: undefined, env: r.env }, r.deps);
    expect(res.ok).toBe(false);
    const secret = r.seen.secrets[0] ?? "";
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(r.store.sessionSecretHash(A)).toBe(hashSessionSecret(secret));
  });

  test("a worker resume ends with the same hash on both sides", async () => {
    const r = await worker();
    expect((await r.w.start()).code).toBe(0);
    await r.w.cli(["worker", "stop"], JSON.stringify({ session_id: A }));
    addRow(r.store, "a", r.w.worktree("A-1"), OLD_HASH);
    r.seen.failAfterStart = true;
    await resumeSession({ session: A, message: "again", env: {} }, r.deps);
    const secret = r.seen.secrets[r.seen.secrets.length - 1] ?? "";
    expect(r.w.inStore((s) => s.sessionSecretHash(A))).toBe(hashSessionSecret(secret));
    expect(r.store.sessionSecretHash(A)).toBe(hashSessionSecret(secret));
  });
});

describe("a devd command in a resumed worker session", () => {
  test("is accepted with the new secret and refused with the old one", async () => {
    const r = await worker();
    expect((await r.w.start()).code).toBe(0);
    await r.w.cli(["worker", "stop"], JSON.stringify({ session_id: A }));
    addRow(r.store, "a", r.w.worktree("A-1"), OLD_HASH);
    // The process starts under the new secret, then the resume reports a failure.
    r.seen.failAfterStart = true;
    await resumeSession({ session: A, message: "again", env: {} }, r.deps);
    // The session is live again, as a later resume or a reconcile of the running unit records.
    expect(r.store.markSessionResumed(A)).toBe(true);
    const secret = r.seen.secrets[r.seen.secrets.length - 1] ?? "";
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    // The real `devd inbox` of the session, run against the HQ store.
    const home = tempDir();
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        db_path: r.dbPath,
        connections: {
          one: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "DEVD_TEST_KEY",
            states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
          },
        },
        projects: { p1: { repo: "/r/o/one", connection: "one" } },
      }),
    );
    const devd = async (value: string) => {
      let err = "";
      const code = await main(["inbox"], {
        clock: new FakeClock(10_000),
        env: { HOME: home, DEVD_TEST_KEY: "k", DEVD_SESSION_ID: A, [SECRET_VARIABLE]: value },
        cwd: home,
        out: () => {},
        err: (t) => {
          err += t;
        },
        which: () => null,
        probe: fakeProbe(),
        version: TEST_VERSION,
        tracker: fakeFactory({ one: new FakeTracker([]) }).factory,
        verifyCard: async () => ({
          result: null,
          error: { kind: "tests-failed", detail: "", output: "" },
        }),
        reviewer: new FakeReviewer(() => ok({ message: "", usage: USAGE })).factory(),
        verifyResults: storedVerifyResults,
        runner: () => new StubRunner(),
        git: gitRunner,
        codeHost: () => {
          throw new Error("no ship");
        },
        readStdin: async () => "{}",
      });
      return { code, err };
    };
    expect((await devd(secret)).code).toBe(0);
    const refused = await devd(OLD_SECRET);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("does not match session");
  });
});

describe("a failed resume whose first reply is lost", () => {
  test("the repeat still gives HQ the hash of the live process", async () => {
    const r = await worker();
    expect((await r.w.start()).code).toBe(0);
    await r.w.cli(["worker", "stop"], JSON.stringify({ session_id: A }));
    addRow(r.store, "a", r.w.worktree("A-1"), OLD_HASH);
    r.seen.failAfterStart = true;
    r.seen.refuseRunning = true;
    r.lose.replies = 1;
    await resumeSession({ session: A, message: "again", env: {} }, r.deps);
    const secret = r.seen.secrets[r.seen.secrets.length - 1] ?? "";
    expect(r.w.inStore((s) => s.sessionSecretHash(A))).toBe(hashSessionSecret(secret));
    expect(r.store.sessionSecretHash(A)).toBe(hashSessionSecret(secret));
  });
});

describe("a resume whose reply is lost", () => {
  test("HQ ends with the hash of the secret the live process got", async () => {
    const r = await worker();
    expect((await r.w.start()).code).toBe(0);
    await r.w.cli(["worker", "stop"], JSON.stringify({ session_id: A }));
    addRow(r.store, "a", r.w.worktree("A-1"), OLD_HASH);
    r.seen.refuseRunning = true;
    r.lose.replies = 1;
    await resumeSession({ session: A, message: "again", env: {} }, r.deps);
    // The first resume ran the process; the repeat found it and launched nothing else.
    const secret = r.seen.secrets[r.seen.secrets.length - 1] ?? "";
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(r.w.inStore((s) => s.sessionSecretHash(A))).toBe(hashSessionSecret(secret));
    expect(r.store.sessionSecretHash(A)).toBe(hashSessionSecret(secret));
  });
});

describe("a relocate start", () => {
  /** A gone session on a full machine, whose resume moves to machine "a". */
  async function moving() {
    const r = await worker();
    addRow(r.store, "full", "/r/full/.devd/worktrees/A-1", OLD_HASH);
    insertOpen(r.store, {
      session_id: "b",
      name: "eng:B-1",
      role: "engineer",
      card_id: "B-1",
      project: "p1",
      machine: "full",
      runtime: "remote",
      handle: "h",
      cwd: "/r/full/.devd/worktrees/B-1",
      status: "running",
      started_at: 1,
    });
    return r;
  }

  test("HQ stores the hash of the secret the new session got", async () => {
    const r = await moving();
    const res = await resumeSession({ session: A, message: undefined, env: {} }, r.deps);
    expect(JSON.stringify(res)).toContain('"ok":true');
    expect(r.store.getSession(A)?.machine).toBe("a");
    const secret = r.seen.secrets[0] ?? "";
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const hash = r.store.sessionSecretHash(A);
    expect(hash).toBe(hashSessionSecret(secret));
    expect(hash).not.toBe(OLD_HASH);
    expect(JSON.stringify(r.logger.lines)).not.toContain(secret);
    expect(dump(r.store, r.dbPath)).not.toContain(secret);
  });

  test("a start that fails before the process runs keeps the old hash", async () => {
    const r = await moving();
    r.seen.failLaunch = true;
    const res = await resumeSession({ session: A, message: undefined, env: {} }, r.deps);
    expect(res.ok).toBe(false);
    expect(r.store.getSession(A)?.machine).toBe("full");
    expect(r.store.sessionSecretHash(A)).toBe(OLD_HASH);
  });
});
