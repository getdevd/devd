import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionSpec } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const NOW = 1_800_000_000_000;

const done = (stdout = ""): Result<RunOutput, RunError> =>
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

/** An Engineer row of C-1 that is gone, with the real Claude runner on a fake `exec`. */
function rig(
  opts: {
    reason?: string;
    resumedAfter?: boolean;
    conversation?: string;
    /** The worktree of the row; unset: an empty folder. */
    cwd?: string;
    /** Runs on the store before the row exists, to seed the card's state. */
    seed?: (store: Store) => void;
    /** Makes the row a verifier's. */
    verifier?: boolean;
    /** The first this many launches end at once. */
    endAtOnce?: number;
  } = {},
) {
  const home = tempDir();
  mkdirSync(join(home, ".claude"));
  const clock = new FakeClock(NOW);
  const cwd = opts.cwd ?? join(home, "worktree");
  if (opts.cwd === undefined) mkdirSync(cwd);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  opts.seed?.(store);
  store.insertSession({
    session_id: ID,
    name: "eng:C-1",
    role: "engineer",
    card_id: "C-1",
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: `devd-session-${ID}`,
    cwd,
    status: "running",
    started_at: clock.now(),
    ...(opts.verifier === true ? { verifier: opts.verifier } : {}),
  });
  if (opts.conversation !== undefined) store.setConversationId(ID, opts.conversation);
  // The card's last review failed: the first message carries that state.
  store.recordReviewVerdict({
    card_id: "C-1",
    base_commit: "b".repeat(40),
    head_tree: "c".repeat(40),
    round: 1,
    verdict: "FAIL",
    findings: JSON.stringify([{ id: "F7", severity: "major" }]),
  });
  clock.advance(60_000);
  if (opts.reason !== undefined)
    store.appendEvent("session.stop-reason", { session: ID, actor: "tick", reason: opts.reason });
  store.recordSessionExit(ID, "stop");
  if (opts.resumedAfter === true) {
    clock.advance(60_000);
    store.markSessionResumed(ID);
    store.recordSessionExit(ID, "stop");
  }
  clock.advance(60_000);
  const launches: RunRequest[] = [];
  // The unit runs from a launch until the row leaves its running state: the row's `seq` moves
  // once for the resume and once more for the next exit.
  let launchSeq: number | null = null;
  const exec = async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
    if (req.cmd === "claude") return done("1.0.0\n");
    if (req.cmd === "systemd-run") {
      launches.push(req);
      launchSeq = store.getSession(ID)?.seq ?? null;
    }
    const seq = store.getSession(ID)?.seq;
    const up =
      launches.length > (opts.endAtOnce ?? 0) &&
      launchSeq !== null &&
      seq !== undefined &&
      seq <= launchSeq + 1;
    return done(req.cmd === "systemctl" ? (up ? "active\n" : "inactive\n") : "");
  };
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(home, "locks"),
    procDir: join(home, "proc"),
    model: "claude-opus-5-5",
    platform: "linux",
    env: { HOME: home, XDG_RUNTIME_DIR: "/run/user/1000" },
    sandbox: { passed: false },
    exec,
  });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: {},
    clock,
    lockDir: join(home, "locks"),
    rolesDir: join(home, "roles"),
    git: async () => err("no git in this test"),
  };
  const resume = () =>
    resumeSession({ session: "eng:C-1", message: "carry on with the real run", env: {} }, deps);
  /** The claude arguments of the one launch, and the first message file next to them. */
  const launched = (n = 0) => {
    const sent = launches[n]?.args ?? [];
    const args = sent.slice(sent.indexOf("claude") + 1);
    let message = args.slice(args.indexOf("--") + 1).join("\n");
    if (message === "")
      message = readFileSync(join(home, "locks", `message-${ID}`), "utf8").toString();
    return { sent, args, message, count: launches.length };
  };
  return { store, resume, launched, launchCount: () => launches.length, cwd, home };
}

const GONE = "the file of your earlier conversation is gone";

/** The projects folder of the rig's Claude home, with a transcript of `ID` when asked. */
function projects(home: string, transcript: boolean): void {
  const dir = join(home, ".claude", "projects", "-worktree");
  mkdirSync(dir, { recursive: true });
  if (transcript) writeFileSync(join(dir, `${ID}.jsonl`), "{}\n");
}

describe("a resume of an Engineer whose conversation file is gone", () => {
  test("starts a new conversation in the same worktree, with no refusal", async () => {
    const r = rig({ reason: "idle 30 minutes" });
    projects(r.home, false);
    const before = r.store.getSession(ID);
    const res = await r.resume();
    expect(res.ok).toBe(true);
    const { args, sent, message, count } = r.launched();
    expect(count).toBe(1);
    expect(args[0]).toBe("--session-id");
    expect(args[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(args[1]).not.toBe(ID);
    expect(args).not.toContain("--resume");
    expect(sent.join(" ")).toContain(r.cwd);
    expect(message.toLowerCase()).toContain(GONE);
    expect(message).not.toContain("context limit");
    expect(message).toContain("carry on with the real run");
    const after = r.store.getSession(ID);
    expect(after?.conversation_id).toBe(args[1]);
    expect(after?.machine).toBe(before?.machine ?? "");
    expect(after?.cwd).toBe(r.cwd);
  });

  test("after a context-limit stop the message still names the context limit", async () => {
    const r = rig({ reason: "context limit" });
    projects(r.home, false);
    expect((await r.resume()).ok).toBe(true);
    const { message, count } = r.launched();
    expect(count).toBe(1);
    expect(message).toContain("context limit");
    expect(message.toLowerCase()).not.toContain(GONE);
  });

  test("a transcript that is there continues the stored conversation", async () => {
    const r = rig({});
    projects(r.home, true);
    expect((await r.resume()).ok).toBe(true);
    expect(r.launched().args.slice(0, 2)).toEqual(["--resume", ID]);
  });

  test("a projects folder that cannot be read continues the stored conversation", async () => {
    const r = rig({});
    // A file where the folder should be: the read fails, so nothing is proved missing.
    writeFileSync(join(r.home, ".claude", "projects"), "not a folder");
    expect((await r.resume()).ok).toBe(true);
    expect(r.launched().args.slice(0, 2)).toEqual(["--resume", ID]);
  });

  test("a verifier gets the refusal and no session starts", async () => {
    const r = rig({ verifier: true });
    projects(r.home, false);
    const res = await r.resume();
    expect(res.ok).toBe(false);
    expect(r.launchCount()).toBe(0);
    if (!res.ok) expect(JSON.stringify(res.error)).toContain("conversation file is gone");
  });

  test("a second start that fails gives one refusal and no third start", async () => {
    const r = rig({ endAtOnce: 1 });
    projects(r.home, false);
    const res = await r.resume();
    expect(res.ok).toBe(false);
    // The first attempt launched nothing; the second one ended at once; there was no third.
    expect(r.launchCount()).toBe(1);
  });
});

describe("a resume of an Engineer on a worker whose conversation file is gone", () => {
  test("runs again one time with a new conversation id", async () => {
    const clock = new FakeClock(1_000_000);
    const opened = Store.open(join(tempDir(), "db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const specs: SessionSpec[] = [];
    class Worker extends StubRunner {
      override async resume(s: Parameters<StubRunner["resume"]>[0], spec?: SessionSpec) {
        if (spec !== undefined) specs.push(spec);
        if (spec?.newConversationId === undefined) {
          const refusal: SessionError = {
            kind: "resume-failed",
            detail: "machine f: the conversation file is gone",
            conversationGone: true,
          };
          return err(refusal);
        }
        return super.resume(s).then(() => ok(undefined));
      }
    }
    const runner = new Worker();
    store.insertSession({
      session_id: "e",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: null,
      machine: "f",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "gone",
      started_at: 1,
    });
    const deps: LifecycleDeps = {
      store,
      runner,
      runnerFor: () => runner,
      clock,
      machines: { f: { slots: 4, ssh: { host: "h", user: "u", key: "/k" } } },
      lockDir: join(tempDir(), "locks"),
      rolesDir: tempDir(),
    };
    const res = await resumeSession({ session: "eng:A-1", message: "go on", env: {} }, deps);
    expect(res.ok).toBe(true);
    expect(specs.length).toBe(2);
    expect(specs[0]?.newConversationId).toBeUndefined();
    expect(specs[1]?.newConversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(specs[1]?.conversationGone).toBe(true);
    expect(store.getSession("e")?.machine).toBe("f");
    expect(store.getSession("e")?.conversation_id).toBe(specs[1]?.newConversationId ?? "");
  });
});
