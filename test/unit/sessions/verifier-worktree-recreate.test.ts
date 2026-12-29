/** A gone Engineer or verifier whose worktree is missing gets it back from the card branch when the tick resumes it. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000d1";
const START = 1_800_000_000_000;

class ResumeRunner implements SessionRunner {
  resumes = 0;
  messages: string[] = [];
  fail: string | null = null;
  async resume(_ref: unknown, spec: { firstMessage: string }): Promise<Result<void, SessionError>> {
    this.resumes++;
    this.messages.push(spec.firstMessage);
    return this.fail === null ? ok(undefined) : err({ kind: "resume-failed", detail: this.fail });
  }
  pane = async (): Promise<never> => {
    throw new Error("unexpected call");
  };
  activity = this.pane;
  start = this.pane;
  stop = this.pane;
  status = this.pane;
  usage = this.pane;
  buckets = this.pane;
  idle = this.pane;
  machineSessions = this.pane;
  outsideWork = this.pane;
  detach = this.pane;
  once = this.pane;
  sendKeys = this.pane;
}

const HEAD = "1111111111111111111111111111111111111111";
const OTHER = "2222222222222222222222222222222222222222";

type Checkouts = Map<string, { branch: string; head: string }>;

/** `worktree add -b <branch> <path> <base>` makes a branch at the base; `worktree add <path> <branch>` needs one. Returns the exit code. */
function addWorktree(
  args: readonly string[],
  branches: ReadonlyMap<string, string>,
  checkouts: Checkouts,
): number {
  const made = args[2] === "-b";
  const [path, branch] = made ? [args[4], args[3]] : [args[2], args[3]];
  const ref = made ? String(args[5]) : `refs/heads/${branch}`;
  if (!made && !branches.has(ref)) return 128;
  mkdirSync(String(path), { recursive: true });
  checkouts.set(String(path), { branch: String(branch), head: branches.get(ref) ?? "" });
  return 0;
}

/** A git that knows the card branches in `branches` and records each command; `worktree add` makes the directory. */
function fakeGit(branches: ReadonlyMap<string, string>) {
  const calls: string[][] = [];
  const checkouts: Checkouts = new Map();
  const runner: GitRunner = async (req) => {
    calls.push([...req.args]);
    const [cmd, sub] = req.args;
    // Heads move: a checkout reads the head of the branch it is given, never a fixed value.
    const done = (exitCode: number, stderr = "") => ok({ exitCode, stdout: "", stderr });
    if (cmd === "rev-parse") {
      const ref = String(req.args.at(-1)).replace("^{commit}", "");
      return done(branches.has(ref) || ref === HEAD ? 0 : 1);
    }
    if (cmd === "worktree" && sub === "add" && req.args[2] === "--detach") {
      mkdirSync(String(req.args[3]), { recursive: true });
      checkouts.set(String(req.args[3]), { branch: "", head: String(req.args[4]) });
      return done(0);
    }
    if (cmd === "worktree" && sub === "add")
      return done(addWorktree(req.args, branches, checkouts), "invalid reference");
    return done(0);
  };
  return { runner, calls, checkouts };
}

/** A gone Engineer whose worktree path is missing, or present when `present`; `branch` says whether the card branch exists. */
function world(opts: { branch: boolean; present?: boolean; verifier?: boolean; gaveUp?: boolean }) {
  const dir = tempDir();
  const repo = join(dir, "repo");
  const cwd =
    opts.verifier === true
      ? join(repo, ".devd", "verifier", "A-1-1")
      : join(repo, ".devd", "worktrees", "A-1");
  if (opts.present === true) mkdirSync(cwd, { recursive: true });
  const git = fakeGit(
    new Map(
      opts.branch
        ? [
            ["refs/heads/devd/A-1", HEAD],
            ["refs/heads/main", OTHER],
          ]
        : [["refs/heads/main", OTHER]],
    ),
  );
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ projects: { p: { repo: "/o/p" } } }));
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const runner = new ResumeRunner();
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  insertOpen(store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd,
    status: "running",
    started_at: START,
    ...(opts.verifier === true ? { verifier: true } : {}),
  });
  store.recordSessionExit(ID, null);
  if (opts.verifier === true)
    store.appendEvent("verifier.checkout", {
      card: "A-1",
      machine: "hq",
      suffix: "1",
      clone: repo,
      path: cwd,
      commit: HEAD,
    });
  if (opts.gaveUp === true)
    for (let i = 0; i < 3; i++)
      store.recordWorktreeMissing(ID, 3, "worktree is missing", "gave up");
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
    git: git.runner,
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          rows: [{ card_id: "A-1", machine: "hq", attention: "gone", exit_reason: null }],
        }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const poll = async () => {
    clock.advance(31 * 60_000);
    const rules = await import("../../../src/tick/rules.ts");
    await rules.produceRules("p", ctx);
  };
  return { store, runner, poll, cwd, git, life, ctx };
}

/** The messages that devd or the session sent to the TL, ops or the EM, not the test's own. */
const toTl = (w: ReturnType<typeof world>) =>
  [...w.store.messagesOf(["tl:p"]), ...w.store.messagesOf(["ops"]), ...w.store.messagesOf(["em"])]
    .length;

/** A wait that the verifier stated and that has ended: the tick resumes it by its own rules. */
async function endedWait(w: ReturnType<typeof world>): Promise<void> {
  w.store.appendEvent("tick.wait-stop", {
    session: ID,
    card: "A-1",
    project: "p",
    until: START + 1,
    reason: "waiting on a deploy",
    started: START,
  });
  await w.poll();
}

describe("a missing verifier worktree is made again at the landing commit", () => {
  test("before the give-up state: made again, resumed, nobody told", async () => {
    const w = world({ branch: false, verifier: true });
    const before = toTl(w);
    await endedWait(w);
    expect(w.runner.resumes).toBe(1);
    expect(w.git.checkouts.get(w.cwd)).toEqual({ branch: "", head: HEAD });
    expect(toTl(w)).toBe(before);
  });

  test("in the give-up state: made again, resumed, nobody told", async () => {
    const w = world({ branch: false, verifier: true, gaveUp: true });
    const before = toTl(w);
    expect(w.store.resumeGaveUp(ID)).toBe(true);
    await endedWait(w);
    expect(w.runner.resumes).toBe(1);
    expect(w.git.checkouts.get(w.cwd)).toEqual({ branch: "", head: HEAD });
    expect(w.store.resumeGaveUp(ID)).toBe(false);
    expect(toTl(w)).toBe(before);
  });

  test("an Engineer's retained worktree that is missing is not made again", async () => {
    const w = world({ branch: true });
    w.store.recordWorktree({
      card_id: "A-1",
      machine: "hq",
      path: w.cwd,
      branch: "devd/A-1",
      retained: true,
      created_at: 1,
    });
    await w.poll();
    expect(w.runner.resumes).toBe(0);
    expect(w.git.checkouts.size).toBe(0);
  });
});
