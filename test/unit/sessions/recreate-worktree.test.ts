/** A gone Engineer whose worktree is missing gets it back from the card branch when the tick resumes it. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverFor } from "../../../src/sessions/lifecycle.ts";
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
      return done(branches.has(ref) ? 0 : 1);
    }
    if (cmd === "worktree" && sub === "add")
      return done(addWorktree(req.args, branches, checkouts), "invalid reference");
    return done(0);
  };
  return { runner, calls, checkouts };
}

/** A gone Engineer whose worktree path is missing, or present when `present`; `branch` says whether the card branch exists. */
function world(opts: { branch: boolean; present?: boolean }) {
  const dir = tempDir();
  const repo = join(dir, "repo");
  const cwd = join(repo, ".devd", "worktrees", "A-1");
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
  writeFileSync(configPath, JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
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
  });
  store.recordSessionExit(ID, null);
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
  return { store, runner, poll, cwd, git, life };
}

describe("resume makes a missing worktree again", () => {
  test("a missing worktree with its branch is made again at the branch head, and the session resumes", async () => {
    const w = world({ branch: true });
    expect(existsSync(w.cwd)).toBe(false);
    await w.poll();
    expect(w.runner.resumes).toBe(1);
    expect(existsSync(w.cwd)).toBe(true);
    expect(w.git.checkouts.get(w.cwd)).toEqual({ branch: "devd/A-1", head: HEAD });
    expect(w.git.calls.some((c) => c[0] === "worktree" && c[1] === "prune")).toBe(true);
  });

  test("with no worktree and no branch the resume fails naming both, and asks the TL once", async () => {
    const w = world({ branch: false });
    await w.poll();
    await w.poll();
    expect(w.runner.resumes).toBe(0);
    const asks = w.store.messagesOf(["tl:p"]).filter((m) => m.text.includes("cannot resume"));
    expect(asks).toHaveLength(1);
    expect(asks[0]?.text).toContain(w.cwd);
    expect(asks[0]?.text).toContain("devd/A-1");
    expect(w.git.checkouts.size).toBe(0);
  });

  test("an existing worktree is kept: git is not asked to make it again", async () => {
    const w = world({ branch: true, present: true });
    writeFileSync(join(w.cwd, "note.txt"), "unsaved");
    await w.poll();
    expect(w.runner.resumes).toBe(1);
    expect(w.git.calls).toEqual([]);
    expect(readFileSync(join(w.cwd, "note.txt"), "utf8")).toBe("unsaved");
  });

  test("the automatic resumes of a card stop at three", async () => {
    const w = world({ branch: true });
    const again = async () => {
      w.store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:p",
        to: "eng:A-1",
        text: "go on",
      });
      const warnings = await recoverFor("eng:A-1", w.life, {});
      return warnings.join("\n");
    };
    for (let i = 1; i <= 3; i++) {
      expect(await again()).not.toContain("the limit");
      expect(w.runner.resumes).toBe(i);
      w.store.recordSessionExit(ID, null);
    }
    expect(await again()).toContain("the limit");
    expect(w.runner.resumes).toBe(3);
  });
});

describe("resume of a card whose landing has no PASS", () => {
  const land = (w: ReturnType<typeof world>, verdict: "PASS" | "FAIL") => {
    w.store.recordLandingEvent(CardId.parse("A-1"), "c", HEAD, { repo: "/r/r" });
    w.store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: HEAD,
        verdict,
        criteria: JSON.stringify([{ n: 1, verdict, evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
  };

  test("a worktree and branch that are both gone are made again at the default branch tip", async () => {
    const w = world({ branch: false });
    land(w, "FAIL");
    await w.poll();
    expect(w.runner.resumes).toBe(1);
    expect(w.git.checkouts.get(w.cwd)).toEqual({ branch: "devd/A-1", head: OTHER });
    expect(w.git.calls.some((c) => c.join(" ").includes("' A-1 >"))).toBe(true);
    expect(w.store.eventsOfKind("resume.worktree-missing")).toHaveLength(0);
  });

  test("a kept worktree that cannot be brought to the tip is named in the resume message", async () => {
    // The fake git answers no commit counts, so the tip cannot be read.
    const w = world({ branch: true, present: true });
    w.store.recordWorktree({
      card_id: "A-1",
      machine: "hq",
      path: w.cwd,
      branch: "devd/A-1",
      created_at: 1,
    });
    land(w, "FAIL");
    await w.poll();
    expect(w.runner.resumes).toBe(1);
    expect(w.runner.messages.join("\n")).toContain(`The worktree ${w.cwd} was not rebased`);
  });
});
