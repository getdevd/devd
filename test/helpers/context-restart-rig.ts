import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import { err, ok, type Result } from "../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../src/core/run.ts";
import { Store } from "../../src/core/store.ts";
import { createClaudeRunner } from "../../src/sessions/claude/runner.ts";
import { type LifecycleDeps, resumeSession } from "../../src/sessions/lifecycle.ts";
import { tempDir } from "./tmp.ts";

export const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
export const STORED = "7a1f0c2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b";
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
export function rig(
  opts: {
    reason?: string;
    resumedAfter?: boolean;
    conversation?: string;
    /** The worktree of the row; unset: an empty folder. */
    cwd?: string;
    /** Runs on the store before the row exists, to seed the card's state. */
    seed?: (store: Store) => void;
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
    const up = launchSeq !== null && seq !== undefined && seq <= launchSeq + 1;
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
  return { store, resume, launched, cwd };
}
