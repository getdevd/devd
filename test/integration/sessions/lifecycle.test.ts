import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { checkSessions } from "../../../src/cli/poll.ts";
import { main } from "../../../src/cli/router.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { ExitReason, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { promptSha } from "../../../src/sessions/first-prompt.ts";
import type { SessionRunnerFactory } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { FakeSessionRunner, inProcessDevd } from "../../helpers/fake-runner.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { boxOf, WRAPPED_SUGGESTION } from "../../helpers/pane-fixtures.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { seedPlan } from "../../helpers/standalone-plan.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// A test starts at most 6 spawns. Each starts up to 12 git children in a row (the preflight
// checks, then the card's worktree), each killed at its 60 s deadline; plus cleanup.
setDefaultTimeout(8 * 12 * 60_000 + 30_000);

const config = (repo: string) => ({
  claude_model: "claude-opus-5-5",
  projects: { p1: { repo } },
});

/** Longer than the run-time limit that an Engineer once had (4 hours). */
const ENGINEER_WALL_TIME_MS = 4 * 60 * 60 * 1000;

const ID1 = "00000000-0000-4000-8000-000000000001";
const ID2 = "00000000-0000-4000-8000-000000000002";
const ID3 = "00000000-0000-4000-8000-000000000003";

async function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config(repo.dir)));
  writeRepoConfig(repo.dir);
  seedPlan(home);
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
      throw new Error("session tests never reach a tracker");
    },
    reviewer: () => {
      throw new Error("session tests never reach a reviewer");
    },
    verifyResults: storedVerifyResults,
    git: gitRunner,
    codeHost: () => {
      throw new Error("session tests never reach a code host");
    },
  };
  const runner: FakeSessionRunner = new FakeSessionRunner(
    inProcessDevd({
      ...base,
      runner: () => {
        throw new Error("a session never starts another session in these tests");
      },
    }),
  );
  async function cli(
    argv: readonly string[],
    factory?: SessionRunnerFactory,
    sessionEnv: Record<string, string> = {},
  ) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      ...base,
      env: { ...env, ...sessionEnv },
      runner: factory ?? runner.factory(),
      readStdin: async () => "",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
    };
    if (argv[0] === "spawn" && argv[1] === "engineer") {
      const card = argv[argv.indexOf("--card") + 1];
      if (card) {
        const db = store();
        try {
          db.saveCardText({
            card_id: LinearId.parse(card),
            connection: "fixture",
            title: "Lifecycle fixture",
            description:
              "## Acceptance criteria\nC1 | kind: pre-merge | assert: lifecycle placement works\n",
            saved_at: clock.now(),
          });
          seedSpecState(db, LinearId.parse(card), "PASS");
        } finally {
          db.close();
        }
      }
    }
    // These tests isolate lifecycle/placement; guard behavior has its own router tests.
    const command =
      argv[0] === "spawn" && argv[1] === "engineer"
        ? [...argv, "--override", "--reason", "lifecycle placement fixture"]
        : argv;
    const code = await main(command, deps);
    return { code, out, err: errText };
  }
  function store(): Store {
    const res = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!res.ok) throw new Error(res.error.kind);
    return res.value;
  }
  function row(id: string) {
    const s = store();
    try {
      return s.getSession(id);
    } finally {
      s.close();
    }
  }
  return { home, repo, clock, runner, cli, store, row };
}

/** One transcript `assistant` entry, as Claude Code writes it. */
function line(id: string, u: readonly [number, number, number, number]): string {
  return JSON.stringify({
    type: "assistant",
    isSidechain: false,
    message: {
      id,
      role: "assistant",
      usage: {
        input_tokens: u[0],
        cache_read_input_tokens: u[1],
        cache_creation_input_tokens: u[2],
        output_tokens: u[3],
      },
    },
  });
}

/** `devd sessions` human output as [name, state, reason] rows. */
function humanRows(out: string): string[][] {
  const [header, ...lines] = out.trim().split("\n");
  expect(header?.split(/\s+/).slice(0, 4)).toEqual(["NAME", "ROLE", "STATE", "REASON"]);
  return lines.map((l) => {
    const [name = "", , state = "", reason = ""] = l.split(/\s+/);
    return [name, state, reason];
  });
}

const JsonSessions = z.object({
  sessions: z.array(
    z.object({ name: z.string(), state: z.string(), exit_reason: z.string().nullable() }),
  ),
});

describe("devd stop and devd resume", () => {
  test("stop then resume --message continues the same conversation with the message", async () => {
    const s = await setup();
    expect((await s.cli(["spawn", "engineer", "--card", "A-1"])).code).toBe(0);
    await s.runner.drain();
    const worktree = join(s.repo.dir, ".devd", "worktrees", "A-1");

    const stopped = await s.cli(["stop", "eng:A-1"]);
    expect(stopped).toMatchObject({ code: 0, err: "" });
    expect(stopped.out).toBe("stopped hq/eng:A-1\n");
    expect(s.row(ID1)).toMatchObject({ status: "gone", exit_reason: "stop", resumed_at: null });

    s.clock.advance(5_000);
    const resumed = await s.cli(["resume", "eng:A-1", "--message", "fix the failing test"]);
    expect(resumed).toMatchObject({ code: 0, err: "", out: "hq/eng:A-1\n" });

    // The same conversation: the runner resumed the original session id and its launch model, in its worktree.
    expect(s.runner.resumes.map((r) => [r.session.sessionId, r.spec.cwd, r.spec.target])).toEqual([
      [ID1, worktree, { role: "engineer", card: LinearId.parse("A-1"), model: "claude-opus-5-5" }],
    ]);
    // The resumed session got the message as its next prompt.
    const prompt = s.runner.calls.find((c) => c.argv.join(" ") === "hook UserPromptSubmit");
    const delivered = JSON.parse(prompt?.stdin ?? "{}");
    expect(delivered).toMatchObject({
      session_id: ID1,
      prompt: s.runner.resumes[0]?.spec.firstMessage,
    });
    const [message, facts, ...extra] = delivered.prompt.split("\n\nContinuation facts:\n");
    expect(message).toBe("fix the failing test");
    expect(extra).toEqual([]);
    expect(facts).toContain("Review: unknown; run devd review --card A-1");
    expect(s.row(ID1)).toMatchObject({
      status: "running",
      exit_reason: null,
      resumed_at: 1_005_000,
    });
    expect(
      await s.runner.status({ sessionId: ID1, name: "eng:A-1", runtime: "fake", handle: ID1 }),
    ).toEqual({ ok: true, value: "running" });
  });

  test("stop takes a session id or an address; stopping an unknown or gone session is refused", async () => {
    const s = await setup();
    await s.cli(["spawn", "em"]);
    expect((await s.cli(["stop", "nope"])).code).toBe(1);
    expect((await s.cli(["stop", "hq/em"])).code).toBe(0);
    const again = await s.cli(["stop", ID1]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("not running");
    expect(s.row(ID1)?.exit_reason).toBe("stop");
  });

  test("stop of a session whose process is already gone records it as gone with no reason", async () => {
    const s = await setup();
    await s.cli(["spawn", "em"]);
    s.runner.kill(ID1);
    const res = await s.cli(["stop", "em"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("already gone");
    expect(s.row(ID1)).toMatchObject({ status: "gone", exit_reason: null });
    expect(s.runner.stops).toEqual([]);
  });

  test("resume without --message sends a default message", async () => {
    const s = await setup();
    await s.cli(["spawn", "em"]);
    await s.cli(["stop", "em"]);
    expect((await s.cli(["resume", "em"])).code).toBe(0);
    expect(s.runner.resumes[0]?.spec.firstMessage.length).toBeGreaterThan(0);
  });

  test("resume refuses a running session, another machine, a missing worktree or full slots, and changes nothing", async () => {
    const s = await setup();
    for (const card of ["A-1", "A-2", "A-3"]) {
      await s.cli(["spawn", "engineer", "--card", card]);
      if (card !== "A-3") await s.cli(["stop", `eng:${card}`]);
    }
    // eng:A-3 runs; eng:A-1 and eng:A-2 are stopped.
    const running = await s.cli(["resume", "eng:A-3"]);
    expect(running.code).toBe(1);
    expect(running.err).toContain("not gone");

    // Another machine: the row says the session ran elsewhere.
    const db = s.store();
    db.insertSession({
      session_id: "remote-1",
      name: "tl:p1",
      role: "tl",
      card_id: null,
      project: "p1",
      machine: "m2",
      runtime: "fake",
      handle: "remote-1",
      cwd: s.repo.dir,
      status: "running",
      started_at: 1,
    });
    db.recordSessionExit("remote-1", null);
    db.close();
    const remoteBefore = s.row("remote-1");
    const remote = await s.cli(["resume", "remote-1"]);
    expect(remote.code).toBe(1);
    expect(remote.err).toContain("m2");
    expect(s.row("remote-1")).toEqual(remoteBefore);

    // A missing worktree.
    const before1 = s.row(ID1);
    rmSync(join(s.repo.dir, ".devd", "worktrees", "A-1"), { recursive: true, force: true });
    // The card branch goes too: a worktree whose branch exists is made again.
    await s.repo.git(["worktree", "prune"]);
    await s.repo.git(["branch", "-D", "devd/A-1"]);
    const missing = await s.cli(["resume", "eng:A-1"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("worktree");
    expect(s.row(ID1)).toEqual(before1);

    // Full slots: start three more Engineers, so four run; eng:A-2 has no free slot.
    for (const card of ["A-4", "A-5", "A-6"])
      expect((await s.cli(["spawn", "engineer", "--card", card])).code).toBe(0);
    const before2 = s.row(ID2);
    const full = await s.cli(["resume", "eng:A-2"]);
    expect(full.code).toBe(1);
    expect(full.err).toContain("the limit is 4");
    expect(s.row(ID2)).toEqual(before2);

    expect(s.runner.resumes).toEqual([]);
    // With a free slot the same resume runs.
    await s.cli(["stop", "eng:A-4"]);
    expect((await s.cli(["resume", "eng:A-2"])).code).toBe(0);
    expect(s.row(ID2)?.resumed_at).not.toBeNull();
  });

  test("resume of a running row whose unit is gone records the exit, then resumes", async () => {
    const s = await setup();
    await s.cli(["spawn", "em"]);
    s.runner.kill(ID1);
    const res = await s.cli(["resume", "em", "--message", "hi"]);
    expect(res.code).toBe(0);
    expect(s.row(ID1)).toMatchObject({ status: "running", exit_reason: null });
    expect(s.row(ID1)?.resumed_at).not.toBeNull();
    expect(s.runner.stops).toEqual([]);
    expect(s.runner.resumes).toHaveLength(1);
    expect(s.runner.resumes[0]?.spec.firstMessage).toBe("hi");
    expect(s.runner.calls.filter((c) => c.argv.join(" ") === "hook UserPromptSubmit")).toHaveLength(
      1,
    );
    const db = s.store();
    const events = db
      .eventsOfKind("session.exit", "session.resume")
      .filter((e) => e.data.session === ID1);
    db.close();
    expect(events.map((e) => e.kind)).toEqual(["session.exit", "session.resume"]);
    expect(events[0]?.data.reason).toBeNull();
  });

  test("resume of a running row whose unit is alive is refused and changes nothing", async () => {
    const s = await setup();
    await s.cli(["spawn", "em"]);
    const before = s.row(ID1);
    const res = await s.cli(["resume", "em"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("not gone");
    expect(s.row(ID1)).toEqual(before);
    expect(s.runner.resumes).toEqual([]);
  });

  test("resume of a running row whose unit status cannot be read is refused and changes nothing", async () => {
    const s = await setup();
    await s.cli(["spawn", "em"]);
    s.runner.kill(ID1);
    s.runner.statusFails.add(ID1);
    const before = s.row(ID1);
    const res = await s.cli(["resume", "em"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("could not be read");
    expect(s.row(ID1)).toEqual(before);
    expect(s.row(ID1)).toMatchObject({ status: "running", exit_reason: null });
    expect(s.runner.resumes).toEqual([]);
  });

  test("resume of a dead running row with a missing worktree records the exit and refuses", async () => {
    const s = await setup();
    await s.cli(["spawn", "engineer", "--card", "A-1"]);
    s.runner.kill(ID1);
    rmSync(join(s.repo.dir, ".devd", "worktrees", "A-1"), { recursive: true, force: true });
    // The card branch goes too: a worktree whose branch exists is made again.
    await s.repo.git(["worktree", "prune"]);
    await s.repo.git(["branch", "-D", "devd/A-1"]);
    const res = await s.cli(["resume", "eng:A-1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("worktree");
    expect(s.row(ID1)).toMatchObject({ status: "gone", exit_reason: null });
    expect(s.runner.resumes).toEqual([]);
  });
});

/** Marks the session as already resumed once after a crash, so a later crash is only told. */
function spendCrashResume(s: Awaited<ReturnType<typeof setup>>, id: string) {
  const db = s.store();
  db.recordAutoResume(id, "crash");
  db.close();
}

describe("devd sessions", () => {
  test("shows running for a live session and gone, with no reason, after its process is killed", async () => {
    const s = await setup();
    await s.cli(["spawn", "em"]);
    const live = await s.cli(["sessions"]);
    expect(live.code).toBe(0);
    expect(humanRows(live.out)).toEqual([["em", "running", "-"]]);
    spendCrashResume(s, ID1);
    s.runner.kill(ID1);
    expect(humanRows((await s.cli(["sessions"])).out)).toEqual([["em", "gone", "-"]]);
    expect(s.row(ID1)).toMatchObject({ status: "gone", exit_reason: null });
    expect(s.runner.stops).toEqual([]);
  });

  test("the config's context limits reach each start and resume, and are read again", async () => {
    const s = await setup();
    const launches: { args: readonly string[]; env: Record<string, string> }[] = [];
    const exec: NonNullable<Parameters<typeof createClaudeRunner>[0]["exec"]> = async (req) => {
      if (req.cmd === "systemd-run") launches.push({ args: req.args ?? [], env: req.env ?? {} });
      return ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: req.cmd === "systemctl" ? "active\n" : "",
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    };
    // An empty process directory: macOS has no /proc, and a Linux host's processes are not
    // this test's, so the stop finds no process left to end.
    const procDir = join(tempDir(), "proc");
    mkdirSync(procDir);
    const real: SessionRunnerFactory = (deps) =>
      createClaudeRunner({ ...deps, newId: () => ID1, sandbox: { passed: false }, exec, procDir });
    const write = (limits: object) =>
      writeFileSync(
        join(s.home, ".devd", "config.json"),
        JSON.stringify({ ...config(s.repo.dir), sessions: { tl: limits } }),
      );
    const seen = (at: number) => {
      const launch = launches[at];
      return [
        launch?.args[(launch?.args.indexOf("--autocompact") ?? -2) + 1],
        launch?.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE,
      ];
    };
    write({ context_tokens: 300000, autocompact_percent: 70 });
    expect((await s.cli(["spawn", "tl", "--project", "p1"], real)).code).toBe(0);
    write({ context_tokens: 100000, autocompact_percent: 50 });
    const stopped = await s.cli(["stop", "tl:p1"], real);
    expect(stopped.err).toBe("");
    const resumed = await s.cli(["resume", "tl:p1"], real);
    expect(resumed.err).toBe("");
    expect(resumed.code).toBe(0);
    expect(launches).toHaveLength(2);
    expect(seen(0)).toEqual(["300000", "70"]);
    expect(seen(1)).toEqual(["100000", "50"]);
  });

  test("a TL, an EM and an Engineer stay running 48 hours on: no role has a run-time limit", async () => {
    const s = await setup();
    await s.cli(["spawn", "tl", "--project", "p1"]);
    await s.cli(["spawn", "em"]);
    await s.cli(["spawn", "engineer", "--card", "A-1"]);
    s.clock.advance(48 * 60 * 60 * 1000);
    expect(humanRows((await s.cli(["sessions"])).out)).toEqual([
      ["tl:p1", "running", "-"],
      ["em", "running", "-"],
      ["eng:A-1", "running", "-"],
    ]);
    expect(s.runner.stops).toEqual([]);
  });

  test("every exit devd causes has its reason; an exit devd did not cause has none", async () => {
    const s = await setup();
    await s.cli(["spawn", "engineer", "--card", "A-1"]);
    await s.cli(["spawn", "engineer", "--card", "A-2"]);
    await s.cli(["spawn", "em"]);
    await s.cli(["stop", "eng:A-1"]);
    spendCrashResume(s, ID3);
    s.runner.kill(ID3);
    s.clock.advance(ENGINEER_WALL_TIME_MS);
    await s.cli(["sessions"]);
    const db = s.store();
    expect(db.listSessions().map((r) => [r.name, r.status, r.exit_reason])).toEqual([
      ["eng:A-1", "gone", "stop"],
      ["eng:A-2", "running", null],
      ["em", "gone", null],
    ]);
    expect(
      db
        .listEvents()
        .filter((e) => e.kind === "session.exit")
        .map((e) => [e.data.name, e.data.reason]),
    ).toEqual([
      ["eng:A-1", "stop"],
      ["em", null],
    ]);
    db.close();
  });

  test("--json carries the same names, states and exit reasons as the human output", async () => {
    const s = await setup();
    await s.cli(["spawn", "engineer", "--card", "A-1"]);
    await s.cli(["spawn", "tl", "--project", "p1"]);
    await s.cli(["spawn", "em"]);
    await s.cli(["stop", "eng:A-1"]);
    spendCrashResume(s, ID3);
    s.runner.kill(ID3);
    const human = humanRows((await s.cli(["sessions"])).out);
    const json = await s.cli(["sessions", "--json"]);
    expect(json.code).toBe(0);
    const parsed = JsonSessions.parse(JSON.parse(json.out)).sessions;
    expect(parsed.map((r) => [r.name, r.state, r.exit_reason ?? "-"])).toEqual(human);
    expect(human).toEqual([
      ["eng:A-1", "gone", "stop"],
      ["tl:p1", "running", "-"],
      ["em", "gone", "-"],
    ]);
  });
});

describe("crash tells", () => {
  const crashTells = (s: Awaited<ReturnType<typeof setup>>, to: string) => {
    const db = s.store();
    const texts = db
      .messagesOf([to])
      .map((m) => m.text)
      .filter((t) => t.includes("ended with no reason a second time"));
    db.close();
    return texts;
  };
  const crash = async (s: Awaited<ReturnType<typeof setup>>, id: string) => {
    spendCrashResume(s, id);
    s.runner.kill(id);
    await s.cli(["sessions"]);
    // Tick writes the crash notice once after observation records the exit.
    await s.cli(["tick"]);
    await s.cli(["tick"]);
  };

  test("a TL's crash goes to the EM when one runs, with the current text", async () => {
    const s = await setup();
    await s.cli(["spawn", "tl", "--project", "p1"]);
    await s.cli(["spawn", "em"]);
    await crash(s, ID1);
    expect(crashTells(s, "em")).toEqual([
      "session tl:p1 ended with no reason a second time; devd resumed it once and will not again. Run devd resume tl:p1 or devd stop tl:p1.",
    ]);
    expect(crashTells(s, "owner")).toEqual([]);
  });

  test("a TL's crash goes to the owner when no EM runs", async () => {
    const s = await setup();
    await s.cli(["spawn", "tl", "--project", "p1"]);
    await crash(s, ID1);
    expect(crashTells(s, "em")).toHaveLength(1);
    expect(crashTells(s, "owner")).toEqual([]);
  });

  test("the EM's crash goes to the owner, not the EM", async () => {
    const s = await setup();
    await s.cli(["spawn", "em"]);
    await crash(s, ID1);
    expect(crashTells(s, "em")).toHaveLength(1);
    expect(crashTells(s, "owner")).toEqual([]);
  });
});

describe("session usage", () => {
  test("an Engineer resumed once: the card's token fields equal its transcript's usage", async () => {
    const s = await setup();
    await s.cli(["spawn", "engineer", "--card", "A-1"]);
    s.runner.transcripts.set(
      ID1,
      [line("m1", [3, 100, 40, 9]), line("m1", [3, 100, 40, 9]), line("m2", [2, 140, 0, 15])].join(
        "\n",
      ),
    );
    await s.cli(["stop", "eng:A-1"]);
    // The stop reads the transcript last, so the card is up to date while it is stopped.
    const stopped = s.store();
    expect(stopped.getCard(CardId.parse("A-1"))).toMatchObject({
      input_tokens: 5,
      cache_read_tokens: 240,
      cache_creation_tokens: 40,
      output_tokens: 24,
    });
    stopped.close();
    await s.cli(["resume", "eng:A-1", "--message", "go on"]);
    // The resumed conversation writes more to the same transcript; m2 appears again.
    s.runner.transcripts.set(
      ID1,
      [
        s.runner.transcripts.get(ID1),
        line("m2", [2, 140, 0, 15]),
        line("m3", [5, 300, 60, 21]),
        line("m3", [5, 300, 60, 21]),
      ].join("\n"),
    );
    await s.cli(["sessions"]);
    await s.cli(["sessions"]);
    const db = s.store();
    const expected = {
      input_tokens: 3 + 2 + 5,
      cache_read_tokens: 100 + 140 + 300,
      cache_creation_tokens: 40 + 0 + 60,
      output_tokens: 9 + 15 + 21,
    };
    expect(db.getCard(CardId.parse("A-1"))).toMatchObject(expected);
    expect(db.getSession(ID1)).toMatchObject(expected);
    db.close();
  });

  test("TL and EM usage is recorded per session and no card's token fields change", async () => {
    const s = await setup();
    await s.cli(["spawn", "engineer", "--card", "A-1"]);
    await s.cli(["spawn", "tl", "--project", "p1"]);
    await s.cli(["spawn", "em"]);
    s.runner.transcripts.set(ID2, line("t1", [1, 2, 3, 4]));
    s.runner.transcripts.set(
      ID3,
      [line("e1", [10, 20, 30, 40]), line("e1", [10, 20, 30, 40])].join("\n"),
    );
    const before = s.store();
    const cards = before.listCards();
    before.close();
    await s.cli(["sessions"]);
    await s.cli(["stop", "tl:p1"]);
    await s.cli(["stop", "em"]);
    const db = s.store();
    expect(db.getSession(ID2)).toMatchObject({
      input_tokens: 1,
      cache_read_tokens: 2,
      cache_creation_tokens: 3,
      output_tokens: 4,
    });
    expect(db.getSession(ID3)).toMatchObject({
      input_tokens: 10,
      cache_read_tokens: 20,
      cache_creation_tokens: 30,
      output_tokens: 40,
    });
    expect(db.listCards()).toEqual(cards);
    db.close();
    const json = JsonSessions.parse(JSON.parse((await s.cli(["sessions", "--json"])).out));
    expect(json.sessions.map((r) => r.name)).toEqual(["eng:A-1", "tl:p1", "em"]);
  });
});

describe("exits devd did not cause, and usage that could not be read at exit", () => {
  test("a process that ends just before devd stop acts is gone with no reason", async () => {
    const s = await setup();
    await s.cli(["spawn", "em"]);
    s.runner.endsBeforeStop.add(ID1);
    const res = await s.cli(["stop", "em"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("already gone");
    expect(s.runner.stops).toEqual([ID1]);
    expect(s.row(ID1)).toMatchObject({ status: "gone", exit_reason: null });
  });

  test("usage that cannot be read at exit is read by a later call, and counted once", async () => {
    const s = await setup();
    await s.cli(["spawn", "engineer", "--card", "A-1"]);
    s.runner.transcripts.set(
      ID1,
      [line("m1", [3, 100, 40, 9]), line("m2", [2, 140, 0, 15]), line("m2", [2, 140, 0, 15])].join(
        "\n",
      ),
    );
    s.runner.unreadable.add(ID1);
    const stopped = await s.cli(["stop", "eng:A-1"]);
    expect(stopped.code).toBe(0);
    expect(stopped.err).toContain("cannot be read");
    expect(s.row(ID1)).toMatchObject({ status: "gone", exit_reason: "stop", input_tokens: null });

    // Still unreadable: the next refresh keeps trying, and changes nothing.
    await s.cli(["sessions"]);
    expect(s.row(ID1)?.input_tokens).toBeNull();

    s.runner.unreadable.delete(ID1);
    // The status read leaves final usage to the poll, which reads it on each pass.
    await s.cli(["sessions"]);
    expect(s.row(ID1)?.input_tokens).toBeNull();
    const pollDeps: CliDeps = {
      clock: s.clock,
      cwd: s.repo.dir,
      env: { PATH: "/usr/bin:/bin", HOME: s.home },
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      tracker: () => {
        throw new Error("session tests never reach a tracker");
      },
      reviewer: () => {
        throw new Error("session tests never reach a reviewer");
      },
      verifyResults: storedVerifyResults,
      git: gitRunner,
      codeHost: () => {
        throw new Error("session tests never reach a code host");
      },
      runner: s.runner.factory(),
      readStdin: async () => "",
      out: () => {},
      err: () => {},
    };
    await checkSessions(pollDeps, config(s.repo.dir));
    await checkSessions(pollDeps, config(s.repo.dir));
    const expected = {
      input_tokens: 5,
      cache_read_tokens: 240,
      cache_creation_tokens: 40,
      output_tokens: 24,
    };
    const db = s.store();
    expect(db.getCard(CardId.parse("A-1"))).toMatchObject(expected);
    expect(db.getSession(ID1)).toMatchObject({ ...expected, exit_reason: "stop" });
    expect(db.getSession(ID1)?.final_usage_at).not.toBeNull();
    db.close();
  });
});

describe("devd resume of a blocked Engineer", () => {
  /** Engineer A-1 gone with `reason`; a block event with `blockReason` when given. */
  async function gone(reason: string, blockReason?: string | null) {
    const t = await engineerRepo();
    await t.spawn("A-1");
    t.runner.kill(ID1);
    t.db((s) => {
      if (blockReason !== undefined)
        s.appendEvent("card.blocked", { card: "A-1", session: ID1, reason: blockReason });
      s.recordSessionExit(ID1, ExitReason.parse(reason));
    });
    return t;
  }
  const unblocked = (t: Awaited<ReturnType<typeof gone>>) =>
    t.db((s) => s.cardEvents("A-1")).filter((e) => e.kind === "card.unblocked");

  test("from a TL session the first message holds the note and the event names the TL", async () => {
    const t = await gone("blocked", "need the answer");
    t.db((s) =>
      s.insertSession({
        session_id: "tl-1",
        name: "tl:p1",
        role: "tl",
        card_id: null,
        project: "p1",
        machine: "hq",
        runtime: "fake",
        handle: "tl-1",
        cwd: t.repo.dir,
        status: "running",
        started_at: 1,
      }),
    );
    // The stored hash is that of the string the runner gets: the hook would consume it.
    const hashed: { matched: boolean | null } = { matched: null };
    const resume = t.runner.resume.bind(t.runner);
    t.runner.resume = async (session, spec) => {
      hashed.matched = t.db((s) => s.consumeFirstPrompt("eng:A-1", promptSha(spec.firstMessage)));
      return resume(session, spec);
    };
    const res = await t.cli(["resume", "eng:A-1", "--message", "use blue"], t.repo.dir, {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "tl-1",
    });
    expect(res.code).toBe(0);
    const first = t.runner.resumes[0]?.spec.firstMessage ?? "";
    expect(first).toStartWith("Your block is cleared by tl:p1 at 1970-01-01T00:16:40.000Z.");
    expect(first).toContain("The block was: need the answer");
    expect(first).toContain("The answer: use blue");
    expect(first).toContain("run devd stuck only for a new blocker");
    expect(first).toContain("do not repeat devd stuck for this blocker");
    expect(first).not.toContain("--blocked");
    expect(unblocked(t).map((e) => e.data)).toEqual([
      { card: "A-1", session: ID1, by: "tl:p1", answer: "use blue" },
    ]);
    expect(hashed.matched).toBe(true);
  });

  test("from outside any session the event names the owner", async () => {
    const t = await gone("blocked", "need the answer");
    await t.cli(["resume", "eng:A-1", "--message", "use blue"]);
    expect(t.runner.resumes[0]?.spec.firstMessage).toStartWith("Your block is cleared by owner at");
    expect(unblocked(t)[0]?.data.by).toBe("owner");
  });

  test("another exit reason gets the message unchanged and no event", async () => {
    for (const reason of ["done", "stop", "wall-time"]) {
      // A stop of a blocked attempt ends as blocked, so the stop case has no block.
      const t = await gone(reason, reason === "stop" ? undefined : "need the answer");
      await t.cli(["resume", "eng:A-1", "--message", "use blue"]);
      const [message, facts, ...extra] = (t.runner.resumes[0]?.spec.firstMessage ?? "").split(
        "\n\nContinuation facts:\n",
      );
      expect(message).toBe("use blue");
      expect(extra).toEqual([]);
      expect(facts).toContain("Review: unknown; run devd review --card A-1");
      expect(unblocked(t)).toEqual([]);
    }
  });

  test("a block with no string reason gets the message unchanged and no event", async () => {
    const t = await gone("blocked", null);
    await t.cli(["resume", "eng:A-1", "--message", "use blue"]);
    const [message, facts, ...extra] = (t.runner.resumes[0]?.spec.firstMessage ?? "").split(
      "\n\nContinuation facts:\n",
    );
    expect(message).toBe("use blue");
    expect(extra).toEqual([]);
    expect(facts).toContain("Review: unknown; run devd review --card A-1");
    expect(unblocked(t)).toEqual([]);
  });

  test("a failed resume stores no event and leaves the exit reason blocked", async () => {
    const t = await gone("blocked", "need the answer");
    t.runner.resume = async () => ({ ok: false, error: { kind: "resume-failed", detail: "boom" } });
    const res = await t.cli(["resume", "eng:A-1", "--message", "use blue"]);
    expect(res.code).toBe(1);
    expect(unblocked(t)).toEqual([]);
    expect(t.db((s) => s.getSession(ID1))?.exit_reason).toBe("blocked");
  });
});

describe("the push fallback", () => {
  test("types the pointer into an idle TL pane whose dim suggestion wraps onto two lines", async () => {
    const s = await setup();
    const db = s.store();
    db.insertSession({
      session_id: ID3,
      name: "tl:p1",
      role: "tl",
      card_id: null,
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: ID3,
      cwd: s.repo.dir,
      status: "running",
      started_at: 1_000,
    });
    db.setIdleSince(ID3, 1_000);
    db.close();
    const pointer = "devd: new message 1 from owner; run devd inbox";
    // The pane the fallback reads: the wrapped suggestion, the pointer typed (two wait reads and the read before Enter), the box emptied.
    const reads = [
      WRAPPED_SUGGESTION,
      WRAPPED_SUGGESTION,
      boxOf(pointer),
      boxOf(pointer),
      boxOf(pointer),
      boxOf(""),
    ];
    s.runner.pane = async () => ok(reads.shift() ?? boxOf(""));
    const res = await s.cli(["tell", "tl:p1", "hello"]);
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    expect(s.runner.keysCalls).toEqual([]);
    expect((await s.cli(["tick"])).code).toBe(0);
    expect(s.runner.keysCalls).toEqual([{ text: pointer }, "Enter"]);
    // The pointer leaves the message for the recipient's inbox and acknowledgement.
    const inbox = await s.cli(["inbox"], undefined, {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: ID3,
    });
    expect(inbox.out).toContain("hello");
    const acked = await s.cli(["ack", "1"], undefined, {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: ID3,
    });
    expect(acked.code).toBe(0);
    const check = s.store();
    try {
      expect(check.pendingMessages(["tl:p1", ID3])).toEqual([]);
    } finally {
      check.close();
    }
  });
});
