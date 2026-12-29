/** A gone Engineer on a reopened landed card gets a worktree at the default branch tip and resumes. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { CardStage } from "../../../src/core/card-stage.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverFor } from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000e1";
const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-done", name: "Done" },
];
const REFUSED = "branch devd/A-1 does not exist";

class ResumeRunner implements SessionRunner {
  resumes = 0;
  async resume(): Promise<Result<void, SessionError>> {
    this.resumes++;
    return ok(undefined);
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

const MAIN_TIP = "2222222222222222222222222222222222222222";
const OLD_SESSION_COMMIT = "1111111111111111111111111111111111111111";

/**
 * A git whose only branch is main, at MAIN_TIP; the card branch was deleted and its old
 * commit is no ref. `worktree add` makes the directory and records the commit its HEAD
 * reads: the commit of the base ref given with `-b`, never a fixed value.
 */
function fakeGit(branch = false) {
  const refs = new Map([["refs/heads/main", MAIN_TIP]]);
  if (branch) refs.set("refs/heads/devd/A-1", OLD_SESSION_COMMIT);
  const heads = new Map<string, string>();
  const add = (args: readonly string[]) => {
    const named = args[0] === "-b";
    const [path, ref] = named ? [args[2], args[3]] : [args[0], `refs/heads/${args[1]}`];
    mkdirSync(String(path), { recursive: true });
    const tip = refs.get(String(ref)) ?? "";
    if (named) refs.set(`refs/heads/${args[1]}`, tip);
    heads.set(String(path), tip);
  };
  const runner: GitRunner = async (req) => {
    const [cmd, sub] = req.args;
    if (cmd === "worktree" && sub === "add") add(req.args.slice(2));
    const missing =
      cmd === "rev-parse" && !refs.has(String(req.args.at(-1)).replace("^{commit}", ""));
    return ok({ exitCode: missing ? 1 : 0, stdout: "", stderr: "" });
  };
  return { runner, heads };
}

function world(reopened: boolean) {
  const dir = tempDir();
  const cwd = join(dir, "repo", ".devd", "worktrees", "A-1");
  const git = fakeGit();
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
    ensure: async () => ok(undefined),
    git: git.runner,
    reopened: async () => reopened,
  };
  return { life, runner, git, cwd, store };
}

describe("resume of a gone Engineer on a card the tracker shows reopened", () => {
  test("the worktree is made on the card branch at the default branch tip and the Engineer resumes", async () => {
    const w = world(true);
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "go on",
    });
    const warnings = await recoverFor("eng:A-1", w.life, {});
    expect(warnings.join("\n")).not.toContain("not resumed");
    expect(w.git.heads.get(w.cwd)).toBe(MAIN_TIP);
    expect(w.git.heads.get(w.cwd)).not.toBe(OLD_SESSION_COMMIT);
    expect(w.runner.resumes).toBe(1);
  });

  test("a card that is not reopened keeps the refusal: no worktree, no resume", async () => {
    const w = world(false);
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "go on",
    });
    const warnings = await recoverFor("eng:A-1", w.life, {});
    expect(warnings.join("\n")).toContain(REFUSED);
    expect(w.git.heads.size).toBe(0);
    expect(existsSync(w.cwd)).toBe(false);
    expect(w.runner.resumes).toBe(0);
  });
});

/** Stores the card's own stage that the tracker `state` stands for. */
function seedStage(store: Store, state: string) {
  const stages: Record<string, CardStage> = {
    "In Progress": "in_progress",
    Todo: "todo",
    Done: "done",
  };
  store.setCardStage("A-1", store.cardStage("A-1"), stages[state] ?? "todo", "test");
}

describe("cardReopened", () => {
  function reopenedWorld(state: string, landed = true) {
    const dir = tempDir();
    const configPath = join(dir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        connections: {
          one: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "KEY",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p: { repo: "/p", connection: "one" }, bare: { repo: "/b" } },
      }),
    );
    const loaded = loadConfig(configPath);
    if (!loaded.ok) throw new Error("config");
    const tracker = new FakeTracker(STATES);
    tracker.put("A-1", state, "Card", "body");
    const opened = Store.open(join(dir, "d.db"), new FakeClock(START));
    if (!opened.ok) throw new Error("store");
    specPass(opened.value, "A-1", "body", "Card");
    seedStage(opened.value, state);
    if (landed)
      opened.value.insertCardIfMissing({
        card_id: CardId.parse("A-1"),
        repo: "r",
        card_class: null,
        spawn_time: null,
        merge_time: 5,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      });
    const run = async (_project: string) => {
      const mod = await import("../../../src/cli/sessions.ts");
      expect(mod.cardReopened).toBeDefined();
      return mod.cardReopened({ card_id: "A-1" }, opened.value);
    };
    return { tracker, run };
  }

  test("a landed card in In Progress or Todo is reopened", async () => {
    for (const state of ["In Progress", "Todo"])
      expect(await reopenedWorld(state).run("p")).toBe(true);
  });

  test("a landed card in Done and an unlanded card are not; a failed tracker read changes nothing", async () => {
    expect(await reopenedWorld("Done").run("p")).toBe(false);
    expect(await reopenedWorld("Todo", false).run("p")).toBe(false);
    const down = reopenedWorld("Todo");
    down.tracker.failWith = { kind: "request-failed", detail: "down" };
    // The stored stage decides: a tracker that cannot be read changes nothing.
    expect(await down.run("p")).toBe(true);
  });
});

describe("devd resume through the real resume dependencies", () => {
  const BODY = "## Goal\n\ng\n";

  function cliWorld(state: string, opts: { branch: boolean }) {
    const home = tempDir("devd-resume-reopened-");
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        connections: {
          one: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "KEY",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p: { repo: join(home, "repo"), connection: "one" } },
      }),
    );
    const cwd = join(home, "repo", ".devd", "worktrees", "A-1");
    const tracker = new FakeTracker(STATES);
    tracker.put("A-1", state, "Card", BODY);
    const { factory } = fakeFactory({ one: tracker });
    const clock = new FakeClock(START);
    const dbPath = join(home, ".devd", "devd.db");
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error("store");
    opened.value.insertCardIfMissing({
      card_id: CardId.parse("A-1"),
      repo: "r",
      card_class: null,
      spawn_time: null,
      merge_time: 5,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    insertOpen(opened.value, {
      session_id: ID,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: ID,
      cwd,
      status: "gone",
      started_at: START,
    });
    specPass(opened.value, "A-1", BODY, "Card");
    seedStage(opened.value, state);
    opened.value.close();
    const git = fakeGit(opts.branch);
    const runner = new StubRunner();
    async function resume() {
      let out = "";
      let errText = "";
      const deps: CliDeps = {
        clock,
        env: { HOME: home, KEY: "k" },
        cwd: home,
        out: (t) => {
          out += t;
        },
        err: (t) => {
          errText += t;
        },
        which: () => null,
        probe: fakeProbe(),
        version: TEST_VERSION,
        tracker: factory,
        reviewer: () => {
          throw new Error("not used");
        },
        verifyResults: () => {
          throw new Error("not used");
        },
        runner: () => runner,
        git: () => git.runner,
        codeHost: () => {
          throw new Error("not used");
        },
        readStdin: async () => "",
      };
      const code = await main(["resume", "eng:A-1"], deps);
      return { code, out, err: errText };
    }
    return { git, cwd, resume };
  }

  test("a reopened card with no branch is resumed on a worktree at the default branch tip", async () => {
    const w = cliWorld("In Progress", { branch: false });
    const res = await w.resume();
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(w.git.heads.get(w.cwd)).toBe(MAIN_TIP);
  });

  test("a reopened card whose branch survived is resumed on that branch, not the default tip", async () => {
    const w = cliWorld("Todo", { branch: true });
    const res = await w.resume();
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(w.git.heads.get(w.cwd)).toBe(OLD_SESSION_COMMIT);
  });

  test("a landed card still in Done keeps the refusal and makes no worktree", async () => {
    const w = cliWorld("Done", { branch: false });
    const res = await w.resume();
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("is Done after landing");
    expect(w.git.heads.size).toBe(0);
  });
});
