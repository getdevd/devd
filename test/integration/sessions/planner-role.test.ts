/** `devd spawn planner`, its launch shape, and its resume after a stop, with a fake runner. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { launchEffort, launchLimits, loadConfig, resolveModel } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { claudeArgs } from "../../../src/sessions/claude/launch.ts";
import { sessionEnv } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner, inProcessDevd } from "../../helpers/fake-runner.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Longest chain in one test: spawn, second spawn, stop and resume; each starts a few git
// children with a 60 s deadline.
setDefaultTimeout(6 * 12 * 60_000 + 30_000);

async function setup(extra: Record<string, unknown> = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: {
        p: { repo: repo.dir, repos: { api: { path: repo.dir }, web: { path: "/srv/web" } } },
      },
      ...extra,
    }),
  );
  writeRepoConfig(repo.dir);
  const clock = new SupervisedClock(1_000_000);
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const base = {
    clock,
    cwd: repo.dir,
    which: whichAll,
    probe: fakeProbe(),
    version: TEST_VERSION,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
  };
  const runner = new FakeSessionRunner(
    inProcessDevd({
      ...base,
      runner: () => {
        throw new Error("never");
      },
    }),
  );
  async function cli(
    argv: readonly string[],
    sessionEnvVars: Record<string, string> = {},
    stdin = "",
  ) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      ...base,
      env: { ...env, ...sessionEnvVars },
      runner: runner.factory(),
      readStdin: async () => stdin,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  function store(): Store {
    const res = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!res.ok) throw new Error(res.error.kind);
    return res.value;
  }
  return { home, repo, clock, runner, cli, store };
}

describe("devd spawn planner", () => {
  test("starts one planner with the TL's launch shape, and a second spawn is refused", async () => {
    const s = await setup();
    const em = await s.cli(["spawn", "em"]);
    expect(em.code).toBe(0);
    const before = s.store().listSessions();
    s.store().close();
    const r = await s.cli(["spawn", "planner", "--project", "p", "--topic", "Plan it"]);
    expect(r).toMatchObject({ code: 0, err: "" });
    await s.runner.drain();

    const specs = s.runner.specs.filter((x) => x.target.role === "planner");
    expect(specs).toHaveLength(1);
    const spec = specs[0];
    if (spec === undefined) throw new Error("no planner spec");
    expect(spec.target).toEqual({ role: "planner", project: "p", topic: "plan-it" });
    expect(spec.cwd).toBe(s.repo.dir);
    expect(spec.firstMessage).toContain("devd review spec");
    expect(spec.firstMessage).toContain("devd roadmap check-base");
    expect(spec.firstMessage).toContain(`api=${s.repo.dir}`);
    expect(spec.firstMessage).toContain("web=/srv/web");

    const db = s.store();
    const rows = db.listSessions();
    const planners = rows.filter((x) => x.role === "planner");
    expect(planners).toHaveLength(1);
    expect(planners[0]).toMatchObject({ name: "planner:p:plan-it", project: "p", card_id: null });
    for (const old of before)
      expect(rows.find((x) => x.session_id === old.session_id)).toEqual(old);
    db.close();

    const args = claudeArgs(spec, "id", "m", false, undefined, undefined);
    const tools = args.slice(args.indexOf("--tools") + 1, args.indexOf("--disable-slash-commands"));
    expect(tools).toEqual(["Bash", "Read", "Edit", "Write"]);
    expect(args[args.indexOf("--disallowedTools") + 1]).toContain("Bash(git push:*)");
    expect(args).toContain("planner:p:plan-it");
    const env = sessionEnv(spec, "id");
    expect(env).toMatchObject({ DEVD_ROLE: "planner", DEVD_PROJECT: "p" });

    // With that environment the hook allows `ls` and denies `git push`.
    const hookEnv = { ...env, DEVD_SESSION_SECRET: "test-secret" };
    const call = (command: string) =>
      s.cli(
        ["hook", "pre-bash"],
        hookEnv,
        JSON.stringify({
          session_id: "id",
          cwd: s.repo.dir,
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command },
        }),
      );
    expect((await call("ls")).code).toBe(0);
    expect((await call("git push origin main")).code).not.toBe(0);

    const second = await s.cli(["spawn", "planner", "--project", "p", "--topic", "Plan it"]);
    expect(second.code).not.toBe(0);
    expect(s.runner.specs.filter((x) => x.target.role === "planner")).toHaveLength(1);
  });

  test("a second topic runs beside the first, the same topic and a bad topic are refused", async () => {
    const s = await setup();
    const spawn = (...topic: string[]) => s.cli(["spawn", "planner", "--project", "p", ...topic]);
    const first = await spawn("--topic", "Plan the Q3 roadmap!");
    expect(first.code).toBe(0);
    expect(first.out).toContain("planner:p:plan-the-q3-roadmap");
    expect((await spawn("--topic", "Other idea")).code).toBe(0);
    const again = await spawn("--topic", "plan the q3 roadmap");
    expect(again.code).not.toBe(0);
    expect(again.err).toContain("planner-running");
    expect(again.err).toContain("planner:p:plan-the-q3-roadmap");
    for (const bad of [[], ["--topic", "!!!"]]) {
      const r = await spawn(...bad);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("--topic");
    }
    const eng = await s.cli(["spawn", "engineer", "--card", "MOX-1", "--topic", "x"]);
    expect(eng.err).toContain("applies to a Planner only");
    await s.runner.drain();
    const msgs = s.runner.specs
      .filter((x) => x.target.role === "planner")
      .map((x) => x.firstMessage);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toContain("Plan the Q3 roadmap!");
    expect(msgs[0]).toContain("do not ask what the idea is");
    expect(msgs[0]).toContain("Repositories:");
  });

  test("a --prompt opens the message and the topic follows", async () => {
    const s = await setup();
    const r = await s.cli([
      "spawn",
      "planner",
      "--project",
      "p",
      "--topic",
      "Plan the Q3 roadmap!",
      "--prompt",
      "Hello",
    ]);
    expect(r.code).toBe(0);
    await s.runner.drain();
    const msg = s.runner.specs.find((x) => x.target.role === "planner")?.firstMessage ?? "";
    expect(msg.startsWith("Hello")).toBe(true);
    expect(msg).toContain("Plan the Q3 roadmap!");
  });

  test("a stopped planner resumes as a planner with the same session id", async () => {
    const s = await setup();
    expect((await s.cli(["spawn", "planner", "--project", "p", "--topic", "Plan it"])).code).toBe(
      0,
    );
    await s.runner.drain();
    const db0 = s.store();
    const id = db0.listSessions().find((r) => r.role === "planner")?.session_id ?? "";
    db0.close();
    expect((await s.cli(["stop", "planner:p:plan-it"])).code).toBe(0);
    s.clock.advance(5_000);
    const resumed = await s.cli(["resume", "planner:p:plan-it"]);
    expect(resumed).toMatchObject({ code: 0, err: "" });
    expect(s.runner.resumes).toHaveLength(1);
    const [first] = s.runner.resumes;
    expect(first?.spec.target).toEqual({ role: "planner", project: "p", topic: "plan-it" });
    expect(id).not.toBe("");
    expect(first?.session.sessionId).toBe(id);
    const db = s.store();
    expect(db.getSession(first?.session.sessionId ?? "")?.status).toBe("running");
    db.close();
  });
});

describe("planner settings from the config", () => {
  test("the model, effort and window come from the planner keys, else the defaults", async () => {
    const set = await setup({
      models: { planner: "claude-sonnet-5-5" },
      effort: { planner: "high" },
      sessions: { planner: { context_tokens: 120000, autocompact_percent: 70 } },
    });
    const bare = await setup();
    const load = (home: string) => {
      const c = loadConfig(join(home, ".devd", "config.json"));
      expect(c.ok).toBe(true);
      if (!c.ok) throw new Error("config");
      return c.value;
    };
    const a = load(set.home);
    expect(resolveModel(a, "planner")).toBe("claude-sonnet-5-5");
    expect(launchEffort(a, "planner")).toBe("high");
    expect(launchLimits(a, "planner")).toMatchObject({
      contextTokens: 120000,
      autocompactPercent: 70,
    });
    const b = load(bare.home);
    expect(resolveModel(b, "planner")).toBe("claude-opus-5-5");
    expect(launchEffort(b, "planner")).toBe("medium");
    expect(launchLimits(b, "planner")).toMatchObject({
      contextTokens: 150000,
      autocompactPercent: 80,
    });
  });
});
