import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { err } from "../../../src/core/result.ts";
import { CardClass, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { parseHookInput } from "../../../src/sessions/claude/hook-input.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import {
  CREDENTIAL_VARIABLES,
  type SessionSpec,
  sessionEnv,
} from "../../../src/sessions/runner.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { REPO_ROOT } from "../../helpers/cli.ts";
import {
  FakeSessionRunner,
  hookCommands,
  inProcessDevd,
  pluginHooks,
} from "../../helpers/fake-runner.ts";
import { FakeSlotPorts } from "../../helpers/fake-slot-ports.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { configuredWorker } from "../../helpers/fake-worker.ts";
import { plantFullBox } from "../../helpers/full-box.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { cacheLaunchCard } from "../../helpers/launch-card.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { seedPlan } from "../../helpers/standalone-plan.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A clock that moves a little on every read, so each hook call has a measurable duration. */
class TickingClock extends SupervisedClock {
  override now(): number {
    this.advance(7);
    return super.now();
  }
}

// A test starts at most 8 spawns. Each starts up to 12 git children in a row (the preflight
// checks, then the card's worktree), each killed at its 60 s deadline; plus cleanup.
setDefaultTimeout(8 * 12 * 60_000 + 30_000);

const config = (repo: string) => ({
  claude_model: "claude-opus-5-5",
  projects: { p1: { repo } },
});

const CALLER_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  PATH: "/usr/bin:/bin",
  ANTHROPIC_API_KEY: "api-key-value",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-value",
  ANTHROPIC_AUTH_TOKEN: "auth-token-value",
  ANTHROPIC_BASE_URL: "https://proxy.invalid",
};

async function setup(
  make: (repo: string) => unknown = config,
  trackerFactory: TrackerFactory = () => {
    throw new Error("spawn tests never reach a tracker");
  },
  envOver: Record<string, string | undefined> = {},
  transport?: Transport,
) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(make(repo.dir)));
  writeRepoConfig(repo.dir);
  seedPlan(home);
  const clock = new TickingClock(1_000_000);
  const box = { dir: tempDir(), ports: new FakeSlotPorts() };
  const env: Record<string, string | undefined> = {
    ...CALLER_ENV,
    HOME: home,
    DEVD_BOX_DIR: box.dir,
    DEVD_BOX_MAX_CHILDREN: "9",
    DEVD_TEST_KEY_ONE: "tracker-key",
    ...envOver,
  };
  const base = {
    clock,
    cwd: repo.dir,
    which: whichAll,
    probe: fakeProbe(),
    version: TEST_VERSION,
    tracker: trackerFactory,
    reviewer: () => {
      throw new Error("spawn tests never reach a reviewer");
    },
    verifyResults: storedVerifyResults,
    git: gitRunner,
    codeHost: () => {
      throw new Error("spawn tests never reach a code host");
    },
  };
  // The fake's devd calls go to a runner that must never be used: a session never spawns.
  const runner: FakeSessionRunner = new FakeSessionRunner(
    inProcessDevd({
      ...base,
      runner: () => {
        throw new Error("a session never starts another session in these tests");
      },
    }),
  );
  /** The env each runner factory call received. */
  const runnerEnvs: Readonly<Record<string, string | undefined>>[] = [];
  const runnerFactory = runner.factory();
  async function cli(argv: readonly string[], stdin = "") {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      ...base,
      env,
      transport,
      slotPorts: () => box.ports,
      runner: (runnerDeps) => {
        runnerEnvs.push(runnerDeps.env);
        return runnerFactory(runnerDeps);
      },
      readStdin: async () => stdin,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
    };
    if (argv[0] === "spawn" && argv[1] === "engineer" && argv.includes("--card")) {
      const db = store();
      try {
        cacheLaunchCard(db, argv[argv.indexOf("--card") + 1] ?? "", clock.now());
      } finally {
        db.close();
      }
    }
    // This suite checks launch, placement and hooks. Admission has separate refusal tests.
    const launch =
      argv[0] === "spawn" && argv[1] === "engineer"
        ? [...argv, "--override", "--reason", "launch fixture"]
        : argv;
    const code = await main(launch, deps);
    return { code, out, err: errText };
  }
  function store(): Store {
    const res = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!res.ok) throw new Error(res.error.kind);
    return res.value;
  }
  return { home, repo, clock, runner, runnerEnvs, cli, store, box };
}

const RUNNING_NEXT =
  "run devd sessions to find the running session; use it, or run devd stop <session> and spawn again";
const RUNNING_EM = { valid: "at most one running EM", next: RUNNING_NEXT };
const RUNNING_TL = { valid: "one running TL per project", next: RUNNING_NEXT };
const RUNNING_ENGINEER = { valid: "one running Engineer per card", next: RUNNING_NEXT };

/** The whole refusal line: the old text after the code, then the two parts from the table. */
function expectRefusalLine(
  stderr: string,
  code: string,
  detail: string,
  row: { valid: string; next: string },
): void {
  const line = stderr.split("\n").find((l) => l.startsWith("devd spawn: refused")) ?? "";
  expect(line).toMatch(new RegExp(`^devd spawn: refused ${code}: .+\\. Valid: .+\\. Next: .+$`));
  expect(line).toBe(
    `devd spawn: refused ${code}: ${detail}. Valid: ${row.valid}. Next: ${row.next}`,
  );
}

const CRIT = "\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It works.";

describe("devd spawn: the card text", () => {
  test("an Engineer spawn saves the card text; a second spawn replaces it", async () => {
    const fake = new FakeTracker([
      { id: "s1", name: "Todo" },
      { id: "s2", name: "In Progress" },
      { id: "s3", name: "In Review" },
      { id: "s4", name: "Done" },
    ]);
    fake.put("A-1", "Todo", "Greet the user", `Say hello.${CRIT}`);
    const withTracker = (repo: string) => ({
      claude_model: "claude-opus-5-5",
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_KEY_ONE",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p1: { repo, connection: "one" } },
    });
    const s = await setup(withTracker, fakeFactory({ one: fake }).factory);
    {
      expect((await s.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
      const saved = () => {
        const store = s.store();
        try {
          return store.getCardText("A-1", "one");
        } finally {
          store.close();
        }
      };
      expect(saved()).toMatchObject({ title: "Greet the user", description: `Say hello.${CRIT}` });
      fake.put("A-1", "Todo", "Greet the user better", `Say hello twice.${CRIT}`);
      await s.cli(["stop", "eng:A-1"]);
      expect((await s.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
      expect(saved()).toMatchObject({
        title: "Greet the user better",
        description: `Say hello twice.${CRIT}`,
      });
    }
  });

  test("only a Release <version> card starts its Engineer with the release script allowed", async () => {
    const fake = new FakeTracker([
      { id: "s1", name: "Todo" },
      { id: "s2", name: "In Progress" },
      { id: "s3", name: "In Review" },
      { id: "s4", name: "Done" },
    ]);
    fake.put("A-1", "Todo", "Release 0.8.24", `Cut it.${CRIT}`);
    fake.put("A-2", "Todo", "Release 0.8", `Not a release.${CRIT}`);
    fake.put("A-3", "Todo", "release 0.8.24", `Lower case.${CRIT}`);
    fake.put("A-4", "Todo", "Release 0.8.24 now", `Extra word.${CRIT}`);
    const withTracker = (repo: string) => ({
      claude_model: "claude-opus-5-5",
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_KEY_ONE",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p1: { repo, connection: "one" } },
    });
    const s = await setup(withTracker, fakeFactory({ one: fake }).factory);
    expect((await s.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
    for (const card of ["A-2", "A-3", "A-4"])
      expect((await s.cli(["spawn", "engineer", "--card", card])).code).toBe(0);
    expect(s.runner.specs.map((x) => x.tools.allowedTools)).toEqual([
      ["Bash(scripts/release.sh:*)"],
      [],
      [],
      [],
    ]);
    // The real launch line carries the rule only for the release card.
    const launched = s.runner.specs.map(
      (x) =>
        claudeLaunch(x, { sessionId: "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10", model: "m" }).args,
    );
    const i = launched[0]?.indexOf("--allowedTools") ?? -1;
    expect(launched[0]?.[i + 1]).toBe("Bash(scripts/release.sh:*)");
    expect(launched[0]?.[i + 2]).toBe("--");
    for (const args of launched.slice(1)) expect(args).not.toContain("--allowedTools");
  });
});

describe("devd spawn: a TL's tracker key", () => {
  test("the key comes from poll.env and does not reach a session", async () => {
    const fake = new FakeTracker([
      { id: "s1", name: "Todo" },
      { id: "s2", name: "In Progress" },
      { id: "s3", name: "In Review" },
      { id: "s4", name: "Done" },
    ]);
    fake.put("A-1", "Todo", "Greet the user", `Say hello.${CRIT}`);
    const withTracker = (repo: string) => ({
      claude_model: "claude-opus-5-5",
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "LINEAR_KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo, connection: "one" } },
    });
    const { factory, built } = fakeFactory({ one: fake });
    const s = await setup(withTracker, factory, {
      DEVD_ROLE: "tl",
      DEVD_TEST_KEY_ONE: undefined,
      ...Object.fromEntries(CREDENTIAL_VARIABLES.map((name) => [name, undefined])),
    });
    writeFileSync(join(s.home, ".devd", "poll.env"), "LINEAR_KEY=file-key-value\n");
    const res = await s.cli(["spawn", "engineer", "--card", "A-1", "--project", "p"]);
    expect(res.code).toBe(0);
    expect(built[0]?.apiKey).toBe("file-key-value");
    expect(fake.calls).toContainEqual({ op: "setState", id: "A-1", stateId: "s2" });
    expect(fake.cards.get("A-1")?.state.name).toBe("In Progress");
    const store = s.store();
    try {
      expect(store.getCardText("A-1", "one")).toMatchObject({ title: "Greet the user" });
    } finally {
      store.close();
    }
    const [spec] = s.runner.specs;
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    for (const name of ["LINEAR_KEY", ...CREDENTIAL_VARIABLES])
      expect(spec.env?.[name]).toBeUndefined();
    expect(JSON.stringify(spec.env)).not.toContain("file-key-value");
    expect(s.runnerEnvs.length).toBeGreaterThan(0);
    for (const env of s.runnerEnvs) {
      for (const name of ["LINEAR_KEY", ...CREDENTIAL_VARIABLES]) expect(env[name]).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain("file-key-value");
    }
    expect(sessionEnv(spec, "id").LINEAR_KEY).toBeUndefined();
    const tl: SessionSpec = { ...spec, target: { role: "tl", project: "p" } };
    expect(sessionEnv(tl, "id").LINEAR_KEY).toBeUndefined();
  });
});

describe("devd spawn", () => {
  test("an Engineer gets the card's worktree, a running row, the card row and an address", async () => {
    const s = await setup();
    const res = await s.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(res).toMatchObject({ code: 0, err: "" });
    expect(res.out).toBe("hq/eng:A-1\n");

    const worktree = join(s.repo.dir, ".devd", "worktrees", "A-1");
    expect(await s.repo.git(["-C", worktree, "branch", "--show-current"])).toBe("devd/A-1");
    expect(await s.repo.git(["worktree", "list", "--porcelain"])).toContain(`worktree ${worktree}`);

    const [spec] = s.runner.specs;
    expect(spec?.target).toEqual({ role: "engineer", card: LinearId.parse("A-1") });
    expect(spec?.cwd).toBe(worktree);
    expect(spec?.rolePromptFile).toBe(join(s.home, ".devd", "roles", "engineer.md"));
    // The Engineer prompt is engineer.md, a blank line, then the autonomy section.
    expect(readFileSync(spec?.rolePromptFile ?? "", "utf8")).toBe(
      `${readFileSync(join(REPO_ROOT, "roles", "engineer.md"), "utf8")}\n${readFileSync(join(REPO_ROOT, "roles", "autonomy.md"), "utf8")}`,
    );
    expect(spec?.firstMessage.length).toBeGreaterThan(0);

    const store = s.store();
    const [row] = store.runningSessions();
    expect(row).toMatchObject({
      session_id: "00000000-0000-4000-8000-000000000001",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "hq",
      runtime: "fake",
      cwd: worktree,
      status: "running",
    });
    const [card] = store.listCards();
    expect(card).toMatchObject({ card_id: "A-1", repo: s.repo.dir, merge_time: null });
    expect(card?.spawn_time).toBe(row?.started_at ?? -1);
    store.close();
  });

  test("an existing card row is left as it was", async () => {
    const s = await setup();
    const before = {
      card_id: CardId.parse("A-1"),
      repo: s.repo.dir,
      card_class: CardClass.parse("4-10"),
      spawn_time: 5,
      merge_time: null,
      wall_time_ms: 77,
      input_tokens: 1,
      cache_read_tokens: 2,
      cache_creation_tokens: 3,
      output_tokens: 4,
    };
    const first = s.store();
    first.upsertCard(before);
    first.close();
    expect((await s.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
    const store = s.store();
    expect(store.listCards()).toEqual([before]);
    store.close();
  });

  test("--prompt is the first message; a TL and the EM work in their devd folders and an EM has no target", async () => {
    const s = await setup();
    expect((await s.cli(["spawn", "tl", "--project", "p1", "--prompt", "plan p1"])).out).toBe(
      "hq/tl:p1\n",
    );
    expect((await s.cli(["spawn", "em"])).out).toBe("hq/em\n");
    expect(s.runner.specs.map((x) => [x.target, x.cwd, x.firstMessage])).toEqual([
      [{ role: "tl", project: "p1" }, join(s.home, ".devd", "sessions", "tl-p1"), "plan p1"],
      [{ role: "em" }, join(s.home, ".devd", "sessions", "em"), expect.any(String)],
    ]);
    const store = s.store();
    expect(store.runningSessions().map((r) => [r.name, r.project, r.card_id])).toEqual([
      ["tl:p1", "p1", null],
      ["em", null, null],
    ]);
    expect(store.listCards()).toEqual([]);
    store.close();
  });

  test("a TL loads tl.md, tl-scan.md, release.md and autonomy.md as its prompt, and so does a resumed TL", async () => {
    const s = await setup();
    // The TL prompt is tl.md, a blank line, the release recipe, a blank line, then the autonomy section.
    const part = (name: string) => readFileSync(join(REPO_ROOT, "roles", name), "utf8");
    const shipped = `${part("tl.md")}\n${part("tl-scan.md")}\n${part("release.md")}\n${part("autonomy.md")}\n${part("environment-recovery.md")}`;
    const promptFile = join(s.home, ".devd", "roles", "tl.md");
    expect((await s.cli(["spawn", "tl", "--project", "p1"])).code).toBe(0);
    const spec = s.runner.specs.at(-1);
    expect(spec?.target).toEqual({ role: "tl", project: "p1" });
    expect(spec?.rolePromptFile).toBe(promptFile);
    const loaded = readFileSync(promptFile, "utf8");
    expect(loaded).toBe(shipped);
    expect(loaded.length).toBeGreaterThan(1500);
    expect(loaded).toContain("You are the TL of one project");
    expect((await s.cli(["stop", "tl:p1"])).code).toBe(0);
    expect(s.runner.resumes).toHaveLength(0);
    expect((await s.cli(["resume", "tl:p1"])).code).toBe(0);
    expect(s.runner.resumes).toHaveLength(1);
    const resumed = s.runner.resumes[0]?.spec;
    expect(resumed?.rolePromptFile).toBe(promptFile);
    expect(readFileSync(resumed?.rolePromptFile ?? "", "utf8")).toBe(shipped);
  });

  test("the limits in code refuse a fifth Engineer, a second Engineer per card, TL per project and EM", async () => {
    const s = await setup((r) => ({
      ...config(r),
      projects: { p1: { repo: r }, p2: { repo: r } },
    }));
    const eng = (card: string) => s.cli(["spawn", "engineer", "--card", card, "--project", "p1"]);
    expect((await eng("A-1")).code).toBe(0);

    const sameCard = await eng("A-1");
    expect(sameCard.code).toBe(1);
    expect(sameCard.err).toContain("an Engineer already runs for card A-1");
    expectRefusalLine(
      sameCard.err,
      "engineer-running",
      "an Engineer already runs for card A-1 (eng:A-1)",
      RUNNING_ENGINEER,
    );

    for (const card of ["A-2", "A-3", "A-4"]) expect((await eng(card)).code).toBe(0);
    const fifth = await eng("A-5");
    expect(fifth.code).toBe(1);
    expect(fifth.err).toContain("4 Engineer sessions already run on hq");
    expect(fifth.err).toContain("limit is 4");
    expect(fifth.err).toMatch(/^devd spawn: refused hq-full: .+\. Valid: .+\. Next: .+$/m);

    expect((await s.cli(["spawn", "tl", "--project", "p1"])).code).toBe(0);
    const secondTl = await s.cli(["spawn", "tl", "--project", "p1"]);
    expect(secondTl.code).toBe(1);
    expect(secondTl.err).toContain("a TL already runs for project p1");
    expectRefusalLine(
      secondTl.err,
      "tl-running",
      "a TL already runs for project p1 (tl:p1)",
      RUNNING_TL,
    );
    expect((await s.cli(["spawn", "tl", "--project", "p2"])).code).toBe(0);

    expect((await s.cli(["spawn", "em"])).code).toBe(0);
    const secondEm = await s.cli(["spawn", "em"]);
    expect(secondEm.code).toBe(1);
    expect(secondEm.err).toContain("an EM already runs");
    expectRefusalLine(secondEm.err, "em-running", "an EM already runs (em)", RUNNING_EM);

    // Refusals start nothing and record nothing; A-5 got no worktree.
    expect(s.runner.specs.map((x) => x.target.role)).toEqual([
      "engineer",
      "engineer",
      "engineer",
      "engineer",
      "tl",
      "tl",
      "em",
    ]);
    const store = s.store();
    expect(
      store
        .runningSessions()
        .map((r) => r.name)
        .sort(),
    ).toEqual(["em", "eng:A-1", "eng:A-2", "eng:A-3", "eng:A-4", "tl:p1", "tl:p2"].sort());
    store.close();
    expect(existsSync(join(s.repo.dir, ".devd", "worktrees", "A-5"))).toBe(false);
  });

  test("a refusal from the runner (no sandbox settings) records no session and no card", async () => {
    const s = await setup();
    s.runner.refuse = { kind: "sandbox-missing", detail: "sandbox.enabled is not true" };
    const res = await s.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("Bash sandbox");
    const store = s.store();
    expect(store.runningSessions()).toEqual([]);
    expect(store.listCards()).toEqual([]);
    store.close();
  });

  test("bad usage exits 2 and starts nothing", async () => {
    const s = await setup();
    for (const argv of [
      ["spawn"],
      ["spawn", "boss"],
      ["spawn", "engineer"],
      ["spawn", "engineer", "--card", "not a card"],
      ["spawn", "tl"],
      ["spawn", "tl", "--project", "nope"],
      ["spawn", "em", "--card", "A-1"],
      ["spawn", "tl", "--project", "p1", "--card", "A-1"],
    ])
      expect({ argv, code: (await s.cli(argv)).code }).toEqual({ argv, code: 2 });
    expect(s.runner.specs).toEqual([]);
  });

  test("a machine config without claude_model is refused before anything starts", async () => {
    const s = await setup((r) => ({ projects: config(r).projects }));
    const res = await s.cli(["spawn", "em"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("claude_model");
    expect(s.runner.specs).toEqual([]);
  });
});

describe("fake session runner", () => {
  test("start and status: a started session is running until stopped, and resumes", async () => {
    const s = await setup();
    const spec: SessionSpec = {
      target: { role: "em" },
      cwd: s.repo.dir,
      rolePromptFile: "/r/em.md",
      firstMessage: "go",
      env: { HOME: s.home, PATH: "/usr/bin" },
      tools: { mcpServers: {}, allowedTools: [] },
    };
    const started = await s.runner.start(spec);
    if (!started.ok) throw new Error("start failed");
    await s.runner.drain();
    expect(started.value.name).toBe("em");
    expect(await s.runner.status(started.value)).toEqual({ ok: true, value: "running" });
    await s.runner.stop(started.value);
    expect(await s.runner.status(started.value)).toEqual({ ok: true, value: "stopped" });
    await s.runner.resume(started.value, { ...spec, firstMessage: "carry on" });
    expect(await s.runner.status(started.value)).toEqual({ ok: true, value: "running" });
    const events = s.runner.calls.map((c) => c.argv.join(" "));
    expect(events).toEqual(["hook SessionStart", "hook SessionEnd", "hook UserPromptSubmit"]);
    expect(JSON.parse(s.runner.calls[2]?.stdin ?? "{}")).toMatchObject({ prompt: "carry on" });
  });

  test("parity: the fake runs the plugin's hooks with the real runner's session environment", async () => {
    // A caller value, so the result does not depend on the host's /run/user directory.
    const s = await setup(undefined, undefined, { XDG_RUNTIME_DIR: "/run/user/1000" });
    s.runner.script = [
      { kind: "tool", tool: "Bash", input: { command: "git status" } },
      { kind: "tool", tool: "Write", input: { file_path: "/scratch/x", content: "" } },
      { kind: "devd", argv: ["metrics", "--card", "A-1", "--json"] },
    ];
    expect((await s.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
    await s.runner.drain();
    const [spec] = s.runner.specs;
    if (spec === undefined) throw new Error("no spec");
    const id = "00000000-0000-4000-8000-000000000001";
    const real = claudeLaunch(spec, { sessionId: id, model: "claude-opus-5-5" });

    // The same hook commands the plugin registers for each tool, in order.
    const hooks = pluginHooks();
    expect(s.runner.tools.map((t) => t.hooks)).toEqual([
      hookCommands(hooks, "PreToolUse", "Bash"),
      hookCommands(hooks, "PreToolUse", "Write"),
    ]);
    expect(hookCommands(hooks, "PreToolUse", "Bash")).toContain("devd hook pre-bash");
    expect(hookCommands(hooks, "PreToolUse", "Write")).toContain("devd hook pre-edit");
    expect(hookCommands(hooks, "PreToolUse", "Edit")).toContain("devd hook pre-edit");

    // Every call, hook or command, sees exactly the environment the real launch plan
    // gives the session. Both sides build it with sessionEnv, so this proves only that
    // the fake and the launch agree; the literal below proves what that environment is.
    expect(s.runner.calls.length).toBeGreaterThan(3);
    // Each launch makes its own session temp folder, so TMPDIR differs by the folder name only.
    for (const call of s.runner.calls)
      expect(call.env).toEqual({
        ...real.env,
        TMPDIR: expect.stringContaining(join(s.home, ".devd", "tmp", "session", "A-1")),
      });
    const worktree = join(s.repo.dir, ".devd", "worktrees", "A-1");
    expect(real.env).toEqual({
      PATH: `${s.home}/.local/bin:/usr/bin:/bin`,
      HOME: s.home,
      XDG_RUNTIME_DIR: "/run/user/1000",
      DISABLE_AUTOUPDATER: "1",
      TMPDIR: expect.stringContaining(join(s.home, ".devd", "tmp", "session", "A-1")),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "init.templateDir",
      GIT_CONFIG_VALUE_0: `${s.home}/.devd/git-template/A-1`,
      DEVD_SESSION_ID: id,
      DEVD_ROLE: "engineer",
      DEVD_CARD: "A-1",
      DEVD_WORKTREE: worktree,
      COMPOSE_PROJECT_NAME: "a-1",
      DEVD_PORT_BASE: "20000",
    });
    expect(spec.cwd).toBe(worktree);

    // Each hook's stdin is what the hook command parses as Claude Code input.
    for (const call of s.runner.calls.filter((c) => c.argv[0] === "hook"))
      expect(parseHookInput(call.stdin).ok).toBe(true);

    // The scripted devd command ran inside the session and saw the card row spawn made.
    const metrics = s.runner.calls.find((c) => c.argv[0] === "metrics");
    expect(metrics?.code).toBe(0);
    expect(
      z
        .object({ cards: z.array(z.object({ card_id: z.string() })) })
        .parse(JSON.parse(metrics?.out ?? "")).cards,
    ).toEqual([{ card_id: "A-1" }]);
  });
});

const HookLine = z.looseObject({
  kind: z.literal("hook"),
  hook: z.string(),
  decision: z.enum(["allow", "deny"]),
  duration_ms: z.number(),
});

function hookLines(home: string) {
  return readFileSync(join(home, ".devd", "devd.log"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((l) => l.kind === "hook")
    .map((l) => HookLine.parse(l));
}

describe("guard hooks in a session", () => {
  test("an Engineer's denied and allowed tool uses, each hook call logged with its duration", async () => {
    const s = await setup();
    const wt = join(s.repo.dir, ".devd", "worktrees", "A-1");
    s.runner.script = [
      { kind: "tool", tool: "Bash", input: { command: "git push origin HEAD" } },
      { kind: "tool", tool: "Bash", input: { command: "git status" } },
      { kind: "tool", tool: "Bash", input: { command: "git commit --no-verify -m wip" } },
      { kind: "tool", tool: "Write", input: { file_path: join(s.repo.dir, "x.ts"), content: "" } },
      { kind: "tool", tool: "Write", input: { file_path: join(wt, "x.ts"), content: "" } },
      { kind: "tool", tool: "Edit", input: { file_path: join(wt, "README.md") } },
      { kind: "tool", tool: "Edit", input: { file_path: join(s.home, ".bashrc") } },
    ];
    expect((await s.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
    await s.runner.drain();
    expect(s.runner.tools.map((t) => [t.tool, t.allowed])).toEqual([
      ["Bash", false],
      ["Bash", true],
      ["Bash", false],
      ["Write", false],
      ["Write", true],
      ["Edit", true],
      ["Edit", false],
    ]);
    expect(s.runner.tools[0]?.reasons.join()).toContain("git push");
    expect(s.runner.tools[2]?.reasons.join()).toContain("--no-verify");
    expect(s.runner.tools[3]?.reasons.join()).toContain("outside the worktree");

    const hookCalls = s.runner.calls.filter((c) => c.argv[0] === "hook");
    const lines = hookLines(s.home);
    expect(lines.map((l) => l.hook)).toEqual(hookCalls.map((c) => c.argv[1] ?? ""));
    for (const line of lines) expect(line.duration_ms).toBeGreaterThan(0);
    expect(lines.filter((l) => l.decision === "deny").map((l) => l.hook)).toEqual([
      "pre-bash",
      "pre-bash",
      "pre-edit",
      "pre-edit",
    ]);
  });

  test("the log holds no command text, so a token in a command never reaches it", async () => {
    const s = await setup();
    s.runner.script = [
      {
        kind: "tool",
        tool: "Bash",
        input: { command: "git push https://x:secret-token-value@example.invalid/r.git" },
      },
    ];
    expect((await s.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
    await s.runner.drain();
    expect(readFileSync(join(s.home, ".devd", "devd.log"), "utf8")).not.toContain("secret-token");
  });

  test("a Claude session devd did not start is not guarded, but the call is still logged", async () => {
    const s = await setup();
    const input = JSON.stringify({
      session_id: "x",
      cwd: s.repo.dir,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git push" },
    });
    expect((await s.cli(["hook", "pre-bash"], input)).code).toBe(0);
    expect(hookLines(s.home).map((l) => [l.hook, l.decision])).toEqual([["pre-bash", "allow"]]);
  });

  test("a devd session whose hook input cannot be read is denied", async () => {
    const s = await setup();
    s.runner.script = [{ kind: "tool", tool: "Bash", input: {} }];
    expect((await s.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
    await s.runner.drain();
    expect(s.runner.tools.map((t) => t.allowed)).toEqual([false]);
  });
});

describe("devd spawn: placement", () => {
  const SSH = { host: "vm-1", user: "dev", key: "/home/u/.ssh/id_ed25519" };
  const withMachines = (machines: (repo: string) => unknown) => (repo: string) => ({
    claude_model: "claude-opus-5-5",
    projects: { p1: { repo } },
    machines: machines(repo),
  });
  const probeA = (result: ReturnType<typeof ran> | ReturnType<typeof unreachable>) =>
    fakeTransport([{ machine: "a", argv: ["devd", "--version"], result }]);
  const unreachable = () => err<TransportError>({ kind: "unreachable", detail: "no route" });
  /** A transport that also answers the worker setup reads, which a configured worker passes. */
  const withSetup = (inner: Transport): Transport => ({
    async exec(machine, argv, opts) {
      return configuredWorker(argv) ?? inner.exec(machine, argv, opts);
    },
  });

  function emptyStore(s: Awaited<ReturnType<typeof setup>>) {
    const store = s.store();
    try {
      expect(store.listSessions()).toEqual([]);
      expect(store.listWorktrees()).toEqual([]);
      expect(store.getCard(CardId.parse("MOX-1"))).toBeNull();
    } finally {
      store.close();
    }
    expect(existsSync(join(s.repo.dir, ".devd", "worktrees", "MOX-1"))).toBe(false);
  }

  test("a spawn placed on a machine whose worker cannot be reached creates nothing", async () => {
    const s = await setup(
      withMachines((repo) => ({ a: { slots: 1, ssh: SSH, repos: { p1: [repo] } } })),
      undefined,
      {},
      withSetup(probeA(ran(0, TEST_VERSION))),
    );
    const res = await s.cli(["spawn", "engineer", "--card", "MOX-1", "--project", "p1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("could not reach a");
    expect(res.err).toContain("nothing was started");
    emptyStore(s);
  });

  /** Answers the probe, and the worker's start with whatever `answer` makes of its stdin. */
  const withWorker = (answer: (stdin: string) => ReturnType<Transport["exec"]>): Transport => ({
    async exec(_machine, argv, opts) {
      if (argv.join(" ") === "devd --version") return ran(0, TEST_VERSION);
      const set = configuredWorker(argv);
      if (set !== undefined) return set;
      if (argv.join(" ") === "devd worker start") return answer(opts.stdin ?? "");
      return err<TransportError>({ kind: "invalid-request", detail: argv.join(" ") });
    },
  });
  const onMachineA = (repo: string) => ({ a: { slots: 1, ssh: SSH, repos: { p1: [repo] } } });

  test("a spawn placed on another machine prints that machine's address", async () => {
    const transport = withWorker(async (stdin) => {
      const req = JSON.parse(stdin);
      return ran(
        0,
        JSON.stringify({
          result: "started",
          session_id: req.attempt,
          name: `eng:${req.card}`,
          handle: "h1",
          cwd: `${req.repo_path}/.devd/worktrees/${req.card}`,
          branch: `devd/${req.card}`,
          secret_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        }),
      );
    });
    const s = await setup(withMachines(onMachineA), undefined, {}, transport);
    const res = await s.cli(["spawn", "engineer", "--card", "MOX-1", "--project", "p1"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(res.out).toBe("a/eng:MOX-1\n");
    const store = s.store();
    try {
      expect(store.listSessions().map((r) => [r.machine, r.runtime, r.handle])).toEqual([
        ["a", "remote", "h1"],
      ]);
    } finally {
      store.close();
    }
    expect(s.runner.specs).toHaveLength(0);
  });

  test("a worker that never answers leaves the start unconfirmed", async () => {
    // hygiene-allow real-deadline: an expected value, not a wait.
    const transport = withWorker(async () => err({ kind: "timeout", timeoutMs: 180_000 }));
    const s = await setup(withMachines(onMachineA), undefined, {}, transport);
    const res = await s.cli(["spawn", "engineer", "--card", "MOX-1", "--project", "p1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("could not confirm the start on a");
    expect(s.runner.specs).toHaveLength(0);
  });

  test("a machine that does not answer is skipped", async () => {
    const s = await setup(
      withMachines((repo) => ({ a: { slots: 1, ssh: SSH, repos: { p1: [repo] } } })),
      undefined,
      {},
      probeA(unreachable()),
    );
    const res = await s.cli(["spawn", "engineer", "--card", "MOX-1", "--project", "p1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("no machine has a free slot for p1 (not reachable: a)");
    emptyStore(s);
  });

  test("hq with one slot takes one Engineer", async () => {
    const s = await setup(
      withMachines(() => ({ hq: { slots: 1, engineers: true } })),
      undefined,
      {},
      probeA(ran(0, TEST_VERSION)),
    );
    const first = await s.cli(["spawn", "engineer", "--card", "MOX-1", "--project", "p1"]);
    expect(first.code).toBe(0);
    expect(first.out).toContain("hq/eng:MOX-1");
    const second = await s.cli(["spawn", "engineer", "--card", "MOX-2", "--project", "p1"]);
    expect(second.code).toBe(1);
    expect(second.err).toContain("no machine has a free slot for p1");
    expect(existsSync(join(s.repo.dir, ".devd", "worktrees", "MOX-2"))).toBe(false);
  });

  test("the probe runs while the sessions lock is free", async () => {
    const inner = probeA(ran(0, TEST_VERSION));
    const got: boolean[] = [];
    let lockDir = "";
    const wrapper: Transport = {
      async exec(machine, argv, opts) {
        // Only the probe is checked here; the start call that follows has its own test.
        if (argv.join(" ") !== "devd --version") return inner.exec(machine, argv, opts);
        mkdirSync(lockDir, { recursive: true });
        const lock = await acquireLock(
          join(lockDir, "spawn.lock"),
          // hygiene-allow real-deadline: the lock is free, so this limit never passes.
          { timeoutMs: 1000 },
          { clock: new SupervisedClock(1_000_000) },
        );
        got.push(lock.ok);
        if (lock.ok) lock.value.release();
        return inner.exec(machine, argv, opts);
      },
    };
    const s = await setup(
      withMachines((repo) => ({ a: { slots: 1, ssh: SSH, repos: { p1: [repo] } } })),
      undefined,
      {},
      wrapper,
    );
    lockDir = join(s.home, ".devd", "locks");
    await s.cli(["spawn", "engineer", "--card", "MOX-1", "--project", "p1"]);
    expect(got).toEqual([true]);
  });
});

describe("devd spawn: the box slot ledger", () => {
  const BOX_FULL = {
    valid: "a free slot in the machine's box ledger, shared with the old queue system",
    next: "wait for a child on this machine to end, or change machines.<name>.slots in the HQ config (a worker takes that number)",
  };
  const plantOther = (s: Awaited<ReturnType<typeof setup>>) => {
    mkdirSync(join(s.box.dir, "slots"), { recursive: true });
    writeFileSync(join(s.box.dir, "slots", "other.1"), "other\n4321\n");
    s.box.ports.alive.add(4321);
  };
  const slotFiles = (s: Awaited<ReturnType<typeof setup>>) => readdirSync(join(s.box.dir, "slots"));

  test("a box held by an Engineer and an external session at 2/2 refuses with that count", async () => {
    const s = await setup(config, undefined, { DEVD_BOX_MAX_CHILDREN: "2" });
    plantFullBox(s.box.dir, s.box.ports);
    const res = await s.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(res.code).toBe(1);
    expectRefusalLine(res.err, "box-full", "box full: 2/2: eng:Z-1,other", BOX_FULL);
    expect(slotFiles(s).sort()).toEqual(["eng:Z-1.1", "other.1"]);
  });

  test("an Engineer on hq at the cap is refused with box-full and nothing starts", async () => {
    const s = await setup(config, undefined, { DEVD_BOX_MAX_CHILDREN: "1" });
    plantOther(s);
    const res = await s.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(res.code).toBe(1);
    expectRefusalLine(res.err, "box-full", "box full: 1/1: other", BOX_FULL);
    expect(s.runner.specs).toHaveLength(0);
    expect(slotFiles(s)).toEqual(["other.1"]);
  });

  test("a TL at the cap starts and takes no slot", async () => {
    const s = await setup(config, undefined, { DEVD_BOX_MAX_CHILDREN: "1" });
    plantOther(s);
    const res = await s.cli(["spawn", "tl", "--project", "p1"]);
    expect(res).toMatchObject({ code: 0, err: "" });
    expect(s.runner.specs).toHaveLength(1);
    expect(slotFiles(s)).toEqual(["other.1"]);
  });

  test("an Engineer on hq under the cap holds a slot with its tmux server's pid", async () => {
    const s = await setup();
    const res = await s.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(res.code).toBe(0);
    const [file] = slotFiles(s);
    const pid = s.box.ports.servers.get("00000000-0000-4000-8000-000000000001");
    expect(readFileSync(join(s.box.dir, "slots", file ?? ""), "utf8")).toBe(`eng:A-1\n${pid}\n`);
  });

  test("an Engineer start the runner refuses leaves no slot", async () => {
    const s = await setup();
    s.runner.refuse = { kind: "start-failed", detail: "the unit did not start" };
    const res = await s.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(res.code).toBe(1);
    expect(slotFiles(s)).toEqual([]);
  });
});
