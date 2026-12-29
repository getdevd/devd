import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { childEnv } from "../../helpers/env.ts";
import { withStore } from "../../helpers/ship-repo.ts";
import { lastingTempDir, tempDir } from "../../helpers/tmp.ts";

// The binary is built once, before any timed test, with its own budget (the compile
// child may take up to 120 s). The longest test then makes ten sequential child calls of
// at most CHILD_MS each, plus setup.
setDefaultTimeout(90_000);
beforeAll(async () => {
  await buildHostBinary();
}, 150_000);

const as = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: ID1 };
/** A call that does not wait returns at once; one that takes longer than this has hung. */
const CHILD_MS = 5_000;
/** A fake-clock time (year 2096) that no real clock has reached. */
const FUTURE_MS = 4_000_000_000_000;

const active = (v: boolean) => JSON.stringify({ stop_hook_active: v });

/** A fake clock that records each sleep and invokes `onSleep`. */
class ScriptedClock extends FakeClock {
  sleeps = 0;
  readonly #onSleep: (n: number) => void;
  constructor(onSleep: (n: number) => void) {
    super(1_000_000);
    this.#onSleep = onSleep;
  }
  override sleep(ms: number): Promise<void> {
    this.#onSleep(++this.sleeps);
    return super.sleep(ms);
  }
}

/**
 * Each case has its own repo, in a dir kept until the file ends: the cases run at once,
 * and the end of one removes the plain temp dirs of all of them.
 */
const ownDir = (prefix: string) => lastingTempDir(prefix, () => {});

async function session() {
  const t = await engineerRepo({}, ownDir("devd-stop-hook-"));
  await t.spawn("A-1");
  // An outcome prevents unrelated session audit work in this fixture.
  t.db((s) => s.appendEvent("card.done", { session: ID1, card: "A-1" }));
  const bin = await buildHostBinary();
  const worktree = t.worktree("A-1");
  /**
   * The real compiled devd as its own process, with a real deadline: run() kills and
   * reaps the whole process group when it passes.
   */
  const request = (args: readonly string[], env: Record<string, string>, stdin?: string) => ({
    cmd: bin,
    args: [...args],
    purpose: "test: devd as a process",
    cwd: worktree,
    env: childEnv(t.repo.home, env),
    ...(stdin === undefined ? {} : { stdin }),
  });
  const devd = (args: readonly string[], env: Record<string, string>, stdin?: string) =>
    exec({ ...request(args, env, stdin), timeoutMs: CHILD_MS });
  const hook = (event: string, stdin: string) => devd(["hook", event], as, stdin);
  const stop = (stdin = active(false)) => hook("Stop", stdin);
  const row = () => t.db((s) => s.getSession(ID1));
  // The hook process reads the real clock. A stamp near zero would be over 24 h old to
  // it and expired, so the tell is stamped far in the future and stays live.
  const tell = (text: string) =>
    withStore(
      t.dbPath,
      (s) =>
        s.addMessage({ kind: "owner-line", type: "message", from: "owner", to: "eng:A-1", text }),
      new FakeClock(FUTURE_MS),
    );
  return { t, devd, hook, stop, row, tell, bin };
}

// The compile is done in beforeAll; the cases start only short calls of the built binary.
// hygiene-allow heavy-concurrent: no case builds or lints, each only runs the binary.
describe.concurrent("devd hook Stop and UserPromptSubmit", () => {
  test("Stop leaves a stored message pending until explicit inbox and ack", async () => {
    const { t, stop, row, tell } = await session();
    const id = tell("use blue");
    const res = await stop();
    expect(res).toMatchObject({ exitCode: 0, stdout: "", timedOut: false });
    expect(row()).toMatchObject({ status: "running" });
    expect(row()?.idle_since).not.toBeNull();
    expect(t.db((s) => s.getMessage(id)?.acked_at)).toBeNull();
    const inbox = await t.cli(["inbox", "--peek"], t.worktree("A-1"), as);
    expect(inbox.code).toBe(0);
    expect(inbox.out).toContain("use blue");
    expect(t.db((s) => s.getMessage(id)?.acked_at)).toBeNull();
    expect((await t.cli(["ack", String(id)], t.worktree("A-1"), as)).code).toBe(0);
    expect(t.db((s) => s.getMessage(id)?.acked_at)).not.toBeNull();
    expect((await t.cli(["inbox", "--peek"], t.worktree("A-1"), as)).out).not.toContain("use blue");
  });

  test("Stop returns before a later tell, which stays pending for inbox", async () => {
    const { t, stop, row } = await session();
    expect(await stop()).toMatchObject({ exitCode: 0, stdout: "", timedOut: false });
    expect(row()).toMatchObject({ status: "running" });
    expect(row()?.idle_since).not.toBeNull();
    expect((await t.cli(["tell", "eng:A-1", "late"])).code).toBe(0);
    expect((await t.cli(["inbox", "--peek"], t.worktree("A-1"), as)).out).toContain("late");
    expect(t.db((s) => s.pendingMessages(["eng:A-1"]).map((m) => m.text))).toEqual(["late"]);
  });

  test("two pending messages stay pending and are both visible in inbox", async () => {
    const { t, stop, tell } = await session();
    const ids = [tell("one"), tell("two")];
    expect((await stop()).stdout).toBe("");
    const inbox = await t.cli(["inbox", "--peek"], t.worktree("A-1"), as);
    expect(inbox.out).toContain("one");
    expect(inbox.out).toContain("two");
    expect(t.db((s) => s.pendingMessages(["eng:A-1"]).map((m) => m.id))).toEqual(ids);
  });

  test("Stop leaves the block count unchanged for active and fresh hooks", async () => {
    const { t, stop, row, tell } = await session();
    const id = tell("again");
    t.db((s) => s.setBlocksInRow(ID1, 8));
    for (const input of [active(true), active(false)]) {
      expect((await stop(input)).stdout).toBe("");
      expect(row()?.blocks_in_row).toBe(8);
      expect(t.db((s) => s.getMessage(id)?.acked_at)).toBeNull();
    }
  });

  test("devd resume sets the count of a gone session back to 0", async () => {
    const { t, row } = await session();
    // A build without the column cannot set the count; that must fail an expectation.
    let setupError = "";
    try {
      t.db((s) => {
        s.setBlocksInRow(ID1, 8);
        s.recordSessionExit(ID1, null);
      });
    } catch (e) {
      setupError = String(e);
    }
    expect(setupError).toBe("");
    expect(row()).toMatchObject({ status: "gone", blocks_in_row: 8 });
    const res = await t.cli(["resume", ID1], t.worktree("A-1"));
    expect(res.code).toBe(0);
    expect(row()).toMatchObject({ status: "running", blocks_in_row: 0 });
  });

  test("with none pending Stop returns immediately and marks idle", async () => {
    const { t, row } = await session();
    const clock = new ScriptedClock(() => {});
    const res = await t.cli(["hook", "Stop"], t.worktree("A-1"), as, active(false), clock);
    expect(res).toMatchObject({ code: 0, out: "" });
    expect(clock.now()).toBe(1_000_000);
    expect(row()).toMatchObject({ status: "running", idle_since: 1_000_000 });
  });

  test("a call without DEVD_SESSION_ID exits 0 and writes nothing", async () => {
    const { devd, tell, row } = await session();
    tell("x");
    const before = row();
    const res = await devd(["hook", "Stop"], {}, active(false));
    expect(res).toMatchObject({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
    expect(row()).toEqual(before);
    expect((await devd(["hook", "UserPromptSubmit"], {}, "{}")).stdout).toBe("");
  });

  test("without DEVD_SESSION_ID the Stop hook does not wait for stdin, which is held open", async () => {
    const { t, tell, row, bin } = await session();
    tell("x");
    const before = row();
    // fd 3 is a FIFO held open for reading and writing here, so it never reaches end of file.
    const fifo = join(ownDir("devd-stop-hook-fifo-"), "stdin");
    const res = await exec({
      cmd: "bash",
      args: [
        "-c",
        'mkfifo "$1" && exec 3<>"$1" && "$2" hook Stop <&3; echo "rc=$?"',
        "bash",
        fifo,
        bin,
      ],
      purpose: "test: the Stop hook with stdin held open",
      timeoutMs: CHILD_MS,
      cwd: t.worktree("A-1"),
      env: t.env,
    });
    expect(res).toMatchObject({ timedOut: false, stdout: "rc=0\n", stderr: "" });
    expect(row()).toEqual(before);
  });

  test("UserPromptSubmit leaves the message pending for inbox", async () => {
    const { t, hook, tell } = await session();
    const id = tell("hello");
    expect((await hook("UserPromptSubmit", "{}")).stdout).toBe("");
    expect(t.db((s) => s.getMessage(id)?.acked_at)).toBeNull();
    expect((await t.cli(["inbox", "--peek"], t.worktree("A-1"), as)).out).toContain("hello");
    expect(t.db((s) => s.getMessage(id)?.acked_at)).toBeNull();
  });
});

describe("migration 11", () => {
  test("a version 10 store with a session opens at version 11 or later with blocks_in_row 0", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path, { create: true, strict: true });
    for (const m of MIGRATIONS.filter((m) => m.version <= 10)) db.run(m.sql);
    db.run("PRAGMA user_version = 10");
    db.run(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
        cwd, status, started_at) VALUES ('s1', 'eng:A-1', 'engineer', 'A-1', NULL, 'hq', 'claude',
        'h', '/w', 'running', 1)`,
    );
    db.close();
    const store = Store.open(path, new FakeClock(5_000));
    if (!store.ok) throw new Error(store.error.kind);
    expect(store.value.schemaVersion()).toBeGreaterThanOrEqual(11);
    expect(store.value.getSession("s1")?.blocks_in_row).toBe(0);
    store.value.close();
  });
});
