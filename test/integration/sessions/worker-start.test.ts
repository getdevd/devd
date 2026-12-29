import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "../../../src/cli/deps.ts";
import { startWorker } from "../../../src/cli/worker.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type RunRequest, run } from "../../../src/core/run.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { type WorkerClient, workerClient } from "../../../src/remote/worker.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { hostSlotPorts } from "../../../src/sessions/claude/slot-ports.ts";
import { type SessionSpec, type SessionTarget, sessionName } from "../../../src/sessions/runner.ts";
import {
  describeSpawnError,
  type SpawnDeps,
  type SpawnRequest,
  sessionsLock,
  spawnSession,
} from "../../../src/sessions/spawn.ts";
import { staleRead } from "../../../src/ship/ship.ts";
import { childEnv, realDeps, recordChild } from "../../helpers/env.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { cacheLaunchCard } from "../../helpers/launch-card.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { A, B, ENV, setup } from "../../helpers/worker-setup.ts";

// Each worker start makes git children, each killed at its 60 s deadline.
setDefaultTimeout(4 * 12 * 60_000 + 30_000);

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** A command's printed reply; a command that printed nothing fails by assertion. */
function reply(out: string) {
  expect(out).not.toBe("");
  return JSON.parse(out);
}

type S = Awaited<ReturnType<typeof setup>>;

/** The whole reply a success prints, as the stored row and the card say it should be. */
function expected(s: S, result: string, attempt = A, card = "A-1") {
  const row = s.inStore((st) => st.getSession(attempt));
  const spec = s.fake.specs.find((sp) => sp.sessionId === attempt);
  return {
    result,
    session_id: attempt,
    name: `eng:${card}`,
    handle: row?.handle,
    cwd: s.worktree(card),
    branch: `devd/${card}`,
    secret_hash:
      spec?.secret === undefined ? expect.stringMatching(/^[0-9a-f]{64}$/) : sha256(spec.secret),
  };
}

describe("devd worker start", () => {
  test("reads an exact start receipt without launching or replacing an Engineer", async () => {
    const s = await setup();
    const request = { attempt: A, card: "A-1", project: "p1" };
    const receipt = (over = {}) =>
      s.cli(["worker", "start-receipt"], JSON.stringify({ ...request, ...over }));
    expect(reply((await receipt()).out)).toEqual({ result: "unknown", session_id: A });
    expect(s.fake.specs).toHaveLength(0);
    expect((await s.start()).code).toBe(EXIT_OK);
    s.fake.probeLive = async () => err({ kind: "status-failed", detail: "unit state unreadable" });
    expect(reply((await receipt()).out)).toMatchObject({ result: "failed" });
    s.fake.probeLive = async () => ok(true);
    expect(reply((await receipt()).out)).toEqual(expected(s, "already-running"));
    expect((await receipt({ card: "A-2" })).code).toBe(EXIT_FAIL);
    expect((await receipt({ project: "p2" })).code).toBe(EXIT_FAIL);
    expect(s.fake.specs).toHaveLength(1);
  });

  test("retirement waits for machine absence and fences a delayed start", async () => {
    const s = await setup();
    const retire = () =>
      s.cli(
        ["worker", "start-receipt"],
        JSON.stringify({ attempt: A, card: "A-1", project: "p1", retire_if_absent: true }),
      );
    s.fake.unitAbsent = false;
    expect(reply((await retire()).out)).toEqual({ result: "unknown", session_id: A });
    s.fake.unitAbsent = true;
    s.fake.onMachine = [{ sessionId: A, name: "eng:A-1" }];
    expect(reply((await retire()).out)).toEqual({ result: "unknown", session_id: A });
    s.fake.onMachine = "machine scan unavailable";
    expect((await retire()).code).toBe(EXIT_FAIL);
    s.fake.onMachine = [];
    expect(reply((await retire()).out)).toEqual({ result: "retired", session_id: A });
    expect(reply((await retire()).out)).toEqual({ result: "retired", session_id: A });
    expect(reply((await s.start()).out)).toEqual({ result: "failed", reason: "attempt retired" });
    expect(s.fake.specs).toHaveLength(0);
    expect(s.inStore((store) => store.eventsWithKey("spawn.attempt-retired", A))).toHaveLength(1);
  });

  test("a worker without Codex dispatch refuses a Codex request before starting a session", async () => {
    const s = await setup();
    const res = await s.start({
      model: "codex-model",
      launch: { runner: "codex", provider: "openai" },
    });
    expect(res.code).toBe(EXIT_FAIL);
    expect(reply(res.out).reason).toContain("Codex Engineer launch is unavailable");
    expect(s.fake.specs).toHaveLength(0);
    expect(s.inStore((store) => store.getSession(A))).toBeNull();
  });

  test("a configured Linux worker passes HQ's pinned Codex choice to the shared runner", async () => {
    const seen: SessionSpec[] = [];
    const homes: string[] = [];
    class RefusingRunner extends StubRunner {
      override async start(spec?: SessionSpec): ReturnType<StubRunner["start"]> {
        if (spec !== undefined) seen.push(spec);
        return err({ kind: "start-failed", detail: "fixture stopped at shared runner" });
      }
    }
    const s = await setup({
      underSshd: () => true,
      probe: fakeProbe({
        claudeInstalled: async () => {
          throw new Error("a Codex Engineer must not check Claude");
        },
      }),
      runner: (deps) => {
        if (deps.codexHome !== undefined) homes.push(deps.codexHome);
        return new RefusingRunner();
      },
    });
    const home = join(s.home, "codex");
    writeFileSync(
      join(s.home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        engineer_runners: { codex: { home } },
        projects: { p1: { repo: s.repo.dir } },
      }),
    );
    const launch = { runner: "codex", provider: "openai" };
    const res = await s.start({ verifier: true, model: "codex-model", launch });
    expect(reply(res.out).reason).toContain("fixture stopped at shared runner");
    expect(homes).toEqual([home]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.target).toMatchObject({
      role: "engineer",
      verifier: true,
      model: "codex-model",
      launch,
    });
    expect(s.inStore((store) => store.getSession(A))).toBeNull();
  });

  test("the delivered worker brief passes the ship read guard, but changed text does not", async () => {
    const s = await setup();
    expect((await s.start()).code).toBe(EXIT_OK);
    const text = s.request().card_text;
    expect(s.inStore((store) => staleRead(store, "A-1", text, false)).ok).toBe(true);
    expect(
      s.inStore((store) =>
        staleRead(store, "A-1", { ...text, description: "Changed scope" }, false),
      ).ok,
    ).toBe(false);
    const changed = { ...text, description: "Changed scope" };
    expect((await s.start({ card_text: changed })).code).toBe(EXIT_OK);
    expect(s.inStore((store) => staleRead(store, "A-1", changed, false)).ok).toBe(false);
  });

  test("a failed post-repair recheck refuses before the runner starts", async () => {
    const s = await setup();
    const repoConfig = join(s.repo.dir, ".devd", "config.json");
    const marker = join(s.home, "recheck-injected");
    const git = join(s.home, "git");
    writeFileSync(
      join(s.repo.dir, "package.json"),
      JSON.stringify({ scripts: { test: "bun test" } }),
    );
    writeFileSync(
      git,
      `#!/bin/sh
if [ ! -e "$RECHECK_MARKER" ] && /usr/bin/grep -q targeted_cmd "$RECHECK_CONFIG"; then
  /usr/bin/touch "$RECHECK_MARKER"
  printf '{' > "$RECHECK_CONFIG"
fi
exec /usr/bin/git "$@"
`,
    );
    chmodSync(git, 0o755);
    s.boxEnv.PATH = `${s.home}:/usr/bin:/bin`;
    s.boxEnv.RECHECK_MARKER = marker;
    s.boxEnv.RECHECK_CONFIG = repoConfig;
    const res = await s.start();
    expect(existsSync(marker)).toBe(true);
    expect(res.code).toBe(EXIT_FAIL);
    expect(reply(res.out).reason).toContain("not valid JSON");
    expect(s.fake.specs).toHaveLength(0);
  });

  test("production CLI setup refuses an absent project and repairs a configured repo", async () => {
    const s = await setup();
    const repoConfig = join(s.repo.dir, ".devd", "config.json");
    writeFileSync(
      join(s.repo.dir, "package.json"),
      JSON.stringify({ scripts: { test: "bun test" } }),
    );
    const original = readFileSync(repoConfig, "utf8");
    const main = join(import.meta.dir, "../../../src/cli/main.ts");
    const env = childEnv(s.home);
    const invoke = async (project: string) => {
      const result = await run(
        {
          cmd: process.execPath,
          args: [main, "setup", "--project", project],
          purpose: "test production setup CLI",
          // hygiene-allow real-deadline: a kill limit for a child that exits after setup; the assertions use its output and exit status.
          timeoutMs: 30_000,
          cwd: s.repo.dir,
          env,
        },
        { ...realDeps(env), onSpawn: recordChild },
      );
      if (!result.ok) throw new Error("production CLI did not start");
      return result.value;
    };
    const refused = await invoke("p10");
    expect(refused.exitCode).toBe(EXIT_FAIL);
    expect(refused.stderr.toString()).toContain('no project named "p10"');
    expect(readFileSync(repoConfig, "utf8")).toBe(original);
    const ready = await invoke("p1");
    expect(ready.exitCode).toBe(EXIT_OK);
    expect(ready.stdout.toString()).toContain("project p1 is ready");
    expect(JSON.parse(readFileSync(repoConfig, "utf8")).verify).toMatchObject({
      targeted_cmd: expect.any(String),
      test_globs: expect.any(Array),
    });
  });
  test("applies repository defaults before start and self-service rechecks the same setup", async () => {
    const s = await setup();
    const repoConfig = join(s.repo.dir, ".devd", "config.json");
    writeFileSync(
      join(s.repo.dir, "package.json"),
      JSON.stringify({ scripts: { test: "bun test" } }),
    );
    const before = JSON.parse(readFileSync(repoConfig, "utf8"));
    expect(before.verify).toBeUndefined();
    let atStart: unknown;
    const start = s.fake.start.bind(s.fake);
    s.fake.start = async (spec) => {
      atStart = JSON.parse(readFileSync(repoConfig, "utf8")).verify;
      return start(spec);
    };
    expect((await s.start()).code).toBe(EXIT_OK);
    expect(atStart).toMatchObject({
      targeted_cmd: expect.any(String),
      test_globs: expect.any(Array),
    });
    writeFileSync(repoConfig, JSON.stringify(before));
    const result = await s.cli(["setup", "--project", "p1"]);
    expect(result.code).toBe(EXIT_OK);
    expect(JSON.parse(readFileSync(repoConfig, "utf8")).verify).toEqual(atStart);
  });

  test("a configured connection works without a key in the session environment", async () => {
    const s = await setup();
    writeFileSync(
      join(s.home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        projects: { p1: { repo: s.repo.dir, connection: "one" } },
        connections: {
          one: {
            kind: "linear",
            workspace: "test",
            team: "A",
            api_key_env: "MISSING_TEST_KEY",
            states: {
              ready: "Ready",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
      }),
    );
    const res = await s.start();
    expect(res.code).toBe(EXIT_OK);
    expect(s.fake.specs).toHaveLength(1);
  });
  test("requires the exact configured project and checks again on retry", async () => {
    const s = await setup();
    const path = join(s.home, ".devd", "config.json");
    const config = (projects: object) =>
      writeFileSync(path, JSON.stringify({ claude_model: "claude-opus-5-5", projects }));
    config({ p10: { repo: s.repo.dir } });
    const refused = await s.start();
    expect(refused.code).toBe(EXIT_FAIL);
    expect(reply(refused.out).reason).toContain('no project named "p1"');
    expect(s.fake.specs).toHaveLength(0);
    config({ p1: { repo: s.repo.dir } });
    expect((await s.start()).code).toBe(EXIT_OK);
    config({ p10: { repo: s.repo.dir } });
    expect(reply((await s.start()).out).result).toBe("already-running");
    expect(s.fake.specs).toHaveLength(1);
  });

  test("worker resume refuses an absent project and rechecks after configuration", async () => {
    const s = await setup();
    expect((await s.start()).code).toBe(EXIT_OK);
    expect((await s.cli(["stop", A])).code).toBe(EXIT_OK);
    const path = join(s.home, ".devd", "config.json");
    writeFileSync(
      path,
      JSON.stringify({ claude_model: "claude-opus-5-5", projects: { p10: { repo: s.repo.dir } } }),
    );
    const request = JSON.stringify({ session_id: A, message: "again" });
    const refused = await s.cli(["worker", "resume"], request);
    expect(refused.code).toBe(EXIT_FAIL);
    expect(reply(refused.out).reason).toContain('no project named "p1"');
    expect(s.fake.resumes).toHaveLength(0);
    writeFileSync(
      path,
      JSON.stringify({ claude_model: "claude-opus-5-5", projects: { p1: { repo: s.repo.dir } } }),
    );
    expect((await s.cli(["worker", "resume"], request)).code).toBe(EXIT_OK);
    expect(s.fake.resumes).toHaveLength(1);
  });

  test("a live resume keeps its normal refusal when project configuration disappears", async () => {
    const s = await setup();
    expect((await s.start()).code).toBe(EXIT_OK);
    const request = JSON.stringify({ session_id: A, message: "again" });
    const before = await s.cli(["worker", "resume"], request);
    writeFileSync(
      join(s.home, ".devd", "config.json"),
      JSON.stringify({ claude_model: "claude-opus-5-5" }),
    );
    const after = await s.cli(["worker", "resume"], request);
    expect(after.code).toBe(EXIT_FAIL);
    expect(reply(after.out)).toEqual(reply(before.out));
    expect(s.fake.resumes).toHaveLength(0);
  });

  test("self-service refuses an absent project and leaves repo configuration alone", async () => {
    const s = await setup();
    const path = join(s.repo.dir, ".devd", "config.json");
    const before = readFileSync(path, "utf8");
    const result = await s.cli(["setup", "--project", "p10", "--repo", s.repo.dir]);
    expect(result.code).toBe(EXIT_FAIL);
    expect(result.err).toContain('no project named "p10"');
    expect(readFileSync(path, "utf8")).toBe(before);
  });
  test("a new attempt starts one session in the card's worktree", async () => {
    const s = await setup();
    const res = await s.start();
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res.out)).toEqual(expected(s, "started"));
    expect(s.fake.specs).toHaveLength(1);
    expect(s.fake.specs[0]?.cwd).toBe(s.worktree("A-1"));
    expect(s.fake.specs[0]?.sessionId).toBe(A);
    s.inStore((st) => {
      expect(st.runningSessions().map((r) => [r.session_id, r.status, r.cwd])).toEqual([
        [A, "running", s.worktree("A-1")],
      ]);
      expect(st.getCardText("A-1", "one")).toMatchObject({ title: "Greet the user" });
    });
  });

  test("the same request again finds the running session and starts nothing", async () => {
    const s = await setup();
    const first = reply((await s.start()).out);
    const res = await s.start();
    expect(res.code).toBe(EXIT_OK);
    const again = reply(res.out);
    expect(again).toEqual(expected(s, "already-running"));
    expect(again).toEqual({ ...first, result: "already-running" });
    expect(s.fake.specs).toHaveLength(1);
    expect(s.inStore((st) => st.listSessions().length)).toBe(1);
  });

  test("a request for an attempt whose unit has ended is refused and starts nothing", async () => {
    const s = await setup();
    await s.start();
    s.fake.kill(A);
    const res = await s.start();
    expect(res.code).toBe(EXIT_FAIL);
    expect(reply(res.out)).toEqual({ result: "failed", reason: "attempt ended" });
    expect(s.fake.specs).toHaveLength(1);
  });

  test("a start cut off after the launch is finished with the row a normal start writes", async () => {
    const s = await setup();
    // The unit is live; the first call died before it wrote the session row.
    const lost = await s.fake.start({
      target: { role: "engineer", card: LinearId.parse("A-1") },
      cwd: s.worktree("A-1"),
      rolePromptFile: join(s.home, "role.md"),
      firstMessage: "go",
      sessionId: A,
      env: {},
      tools: { mcpServers: {}, allowedTools: [] },
    });
    expect(lost.ok).toBe(true);
    expect(s.inStore((st) => st.getSession(A))).toBeNull();

    const res = await s.start();
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res.out)).toEqual(expected(s, "already-running"));
    const control = await s.start({ attempt: B, card: "A-2" });
    expect(reply(control.out)).toEqual(expected(s, "started", B, "A-2"));
    expect(s.fake.specs).toHaveLength(2);

    s.inStore((st) => {
      expect(st.listSessions().filter((r) => r.session_id === A)).toHaveLength(1);
      const row = st.getSession(A);
      const ctl = st.getSession(B);
      if (row === null || ctl === null) throw new Error("a row is missing");
      // The fake's handle is the session id, so it is checked on its own.
      expect([row.handle, ctl.handle]).toEqual([A, B]);
      const same = ({ session_id, name, card_id, cwd, handle, started_at, ...rest }: typeof row) =>
        rest;
      expect(same(row)).toEqual(same(ctl));
      expect(row).toMatchObject({
        role: "engineer",
        project: "p1",
        machine: "hq",
        status: "running",
      });
    });

    expect((await s.cli(["stop", A])).code).toBe(EXIT_OK);
    expect((await s.cli(["resume", A, "--message", "again"])).code).toBe(EXIT_OK);
    const [resumed] = s.fake.resumes;
    expect(resumed?.spec.cwd).toBe(s.worktree("A-1"));
    expect(resumed?.spec.target).toEqual({ role: "engineer", card: LinearId.parse("A-1") });
    const [message, facts, ...extra] = (resumed?.spec.firstMessage ?? "").split(
      "\n\nContinuation facts:\n",
    );
    expect(message).toBe("again");
    expect(extra).toEqual([]);
    expect(facts).toContain("Review: unknown; run devd review --card A-1");
  });

  test("a start waits for the sessions lock and proceeds when it is released; the same request after it is already-running", async () => {
    const s = await setup();
    const held = await sessionsLock({ lockDir: s.lockDir, clock: s.clock });
    if (!held.ok) throw new Error(held.error);
    let sleeps = 0;
    s.clock.onSleep = () => {
      sleeps++;
      held.value.release();
    };
    const res = await s.start();
    expect(sleeps).toBe(1);
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res.out)).toEqual(expected(s, "started"));
    // The same request, which now finds the lock free: the session it made, no second launch.
    s.clock.onSleep = null;
    const again = await s.start();
    expect(again.code).toBe(EXIT_OK);
    expect(reply(again.out)).toEqual({ ...reply(res.out), result: "already-running" });
    expect(s.fake.specs).toHaveLength(1);
    expect(s.inStore((st) => st.listSessions())).toHaveLength(1);
  });

  test("a start that never gets the sessions lock fails at the lock timeout and starts nothing", async () => {
    const s = await setup();
    const held = await sessionsLock({ lockDir: s.lockDir, clock: s.clock });
    if (!held.ok) throw new Error(held.error);
    try {
      const res = await s.start();
      expect(res.code).toBe(EXIT_FAIL);
      const failure = reply(res.out);
      expect(failure.result).toBe("failed");
      expect(failure.reason).toContain("gave up after 120000 ms");
      expect(s.fake.specs).toHaveLength(0);
    } finally {
      held.value.release();
    }
  });

  test("a repo path that is not a git repo is refused and creates nothing", async () => {
    const s = await setup();
    const res = await s.start({ repo_path: tempDir() });
    expect(res.code).toBe(EXIT_FAIL);
    const failure = reply(res.out);
    expect(failure.result).toBe("failed");
    expect(failure.reason).toContain("refused, nothing was created");
    expect(failure.reason).toContain("is not a git repo");
    expect(s.fake.specs).toHaveLength(0);
    expect(existsSync(s.worktree("A-1"))).toBe(false);
    expect(s.inStore((st) => st.listSessions())).toEqual([]);
  });

  test.each([
    ["not JSON", () => "not json"],
    ["a non-UUID attempt", (s: S) => JSON.stringify(s.request({ attempt: "x" }))],
    ["an unknown key", (s: S) => JSON.stringify({ ...s.request(), extra: 1 })],
  ])("input that is %s fails with a usage exit and creates nothing", async (_name, make) => {
    const s = await setup();
    const input = make(s);
    const res = await s.cli(["worker", "start"], input);
    expect(res.code).toBe(EXIT_USAGE);
    expect(reply(res.out).result).toBe("failed");
    expect(s.fake.specs).toHaveLength(0);
    expect(existsSync(s.worktree("A-1"))).toBe(false);
    expect(s.inStore((st) => st.listSessions())).toEqual([]);
  });

  test("an unknown verb is a usage error, and the worker is not listed", async () => {
    const s = await setup();
    expect((await s.cli(["worker", "bogus"])).code).toBe(EXIT_USAGE);
    const bare = await s.cli([]);
    expect(bare.code).toBe(EXIT_USAGE);
    expect(bare.out).not.toContain("worker");
  });
});

describe("spawnSession with a session id", () => {
  test("records the row under that id, as a spawn without one does", async () => {
    const s = await setup();
    const store = s.store();
    try {
      const deps = {
        store,
        runner: s.fake,
        clock: s.clock,
        logger: new MemoryLogger(s.clock),
        lockDir: join(s.home, ".devd", "locks"),
        rolesDir: join(s.home, ".devd", "roles"),
      };
      const target: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };
      const make = (card: string, sessionId?: string) => ({
        target: { role: "engineer", card: LinearId.parse(card) } satisfies SessionTarget,
        prompt: undefined,
        cwd: s.repo.dir,
        env: ENV,
        repo: s.repo.dir,
        project: "p1",
        sessionId,
      });
      const withId = await spawnSession(make("A-1", A), deps);
      const without = await spawnSession(make("A-2"), deps);
      expect(withId).toEqual({
        ok: true,
        value: { address: `hq/${sessionName(target)}`, sessionId: A },
      });
      expect(without.ok).toBe(true);
      const row = store.getSession(A);
      const ctl = store.runningSessions().find((r) => r.card_id === "A-2");
      if (row === null || ctl === undefined) throw new Error("a row is missing");
      const same = ({ session_id, name, card_id, cwd, handle, started_at, ...rest }: typeof row) =>
        rest;
      expect(same(row)).toEqual(same(ctl));
      expect(row).toMatchObject({
        name: "eng:A-1",
        card_id: "A-1",
        status: "running",
        runtime: "fake",
      });
    } finally {
      store.close();
    }
  });
});

describe("devd worker start: a long card text", () => {
  const title = "Long card";
  const description = `## First heading\n${"line of text\n".repeat(900)}\n6. last criterion`;
  const full = `Card A-1: ${title}\n\n${description.trim()}`;
  const long = {
    brief: "Card A-1. Read it first, in full, from /hq/home/briefs/A-1.md.",
    card_text: { connection: "one", title, description },
  };

  /** The worker client over a transport that runs `devd worker start` in this process. */
  const client = (s: S): WorkerClient =>
    workerClient({
      async exec(_machine, argv, opts) {
        const res = await s.cli(argv.slice(1), opts.stdin ?? "");
        return ok({ ...ran(res.code, res.out).value, stderr: res.err });
      },
    });

  test("is on this host with the card text's bytes before the Engineer starts", async () => {
    const s = await setup();
    expect(full.length).toBeGreaterThan(8000);
    const file = join(s.home, ".devd", "briefs", "A-1.md");
    const atStart: (string | null)[] = [];
    const start = s.fake.start.bind(s.fake);
    s.fake.start = async (spec) => {
      atStart.push(existsSync(file) ? readFileSync(file, "utf8") : null);
      return start(spec);
    };
    const res = await client(s).start("w1", StartRequest.parse(s.request(long)));
    expect(res.ok && res.value.result).toBe("started");
    expect(atStart).toEqual([full]);
    const message = s.fake.specs[0]?.firstMessage ?? "";
    expect(message).toContain(file);
    expect(message).not.toContain("/hq/home");
  });

  test("a brief that cannot be written fails the start and starts no Engineer", async () => {
    const s = await setup();
    writeFileSync(join(s.home, ".devd", "briefs"), "not a directory");
    const res = await s.start(long);
    expect(res.code).toBe(EXIT_FAIL);
    expect(reply(res.out).reason).toContain("could not write the brief file");
    expect(s.fake.specs).toHaveLength(0);
  });
});

describe("devd worker start: the box slot ledger", () => {
  const slotFiles = (s: S) =>
    existsSync(join(s.box.dir, "slots")) ? readdirSync(join(s.box.dir, "slots")) : [];
  const lines = (s: S, file: string) =>
    readFileSync(join(s.box.dir, "slots", file), "utf8")
      .split("\n")
      .slice(0, 2);

  test("an Engineer holds a slot named for the session, with its tmux server's pid on line 2", async () => {
    const s = await setup();
    s.box.ports.servers.set(A, 5151);
    s.box.ports.alive.add(5151);
    expect((await s.start()).code).toBe(EXIT_OK);
    const [file, ...rest] = slotFiles(s);
    expect(rest).toEqual([]);
    expect(lines(s, file ?? "")).toEqual(["eng:A-1", "5151"]);
  });

  test("an Engineer at the cap is refused with box-full and starts no session", async () => {
    const s = await setup();
    s.boxEnv.DEVD_BOX_MAX_CHILDREN = "1";
    mkdirSync(join(s.box.dir, "slots"), { recursive: true });
    writeFileSync(join(s.box.dir, "slots", "other.1"), "other\n4321\n");
    s.box.ports.alive.add(4321);
    const res = await s.start();
    expect(res.code).toBe(EXIT_FAIL);
    const body = reply(res.out);
    expect(body.result).toBe("failed");
    expect(body.reason).toStartWith("refused box-full: box full: 1/1: other. Valid: ");
    expect(s.fake.specs).toHaveLength(0);
    expect(slotFiles(s)).toEqual(["other.1"]);
  });

  test("a bad cap is refused with box-full and the old script's text", async () => {
    const s = await setup();
    s.boxEnv.DEVD_BOX_MAX_CHILDREN = "abc";
    const res = await s.start();
    expect(res.code).toBe(EXIT_FAIL);
    expect(reply(res.out).reason).toStartWith("refused box-full: bad box cap: abc. Valid: ");
    expect(s.fake.specs).toHaveLength(0);
    expect(slotFiles(s)).toEqual([]);
  });

  test("a start that fails after the take leaves no slot", async () => {
    const s = await setup();
    s.fake.refuse = { kind: "start-failed", detail: "the unit did not start" };
    const res = await s.start();
    expect(res.code).toBe(EXIT_FAIL);
    expect(slotFiles(s)).toEqual([]);
  });

  test("a session whose tmux server pid cannot be read is stopped and leaves no slot", async () => {
    const s = await setup();
    s.box.ports.noServer = true;
    const res = await s.start();
    expect(res.code).toBe(EXIT_FAIL);
    expect(s.fake.stops).toEqual([A]);
    expect(slotFiles(s)).toEqual([]);
  });

  test("stopping the session releases its slot", async () => {
    const s = await setup();
    await s.start();
    expect(slotFiles(s)).toHaveLength(1);
    expect((await s.cli(["stop", A])).code).toBe(EXIT_OK);
    expect(slotFiles(s)).toEqual([]);
  });

  test("the same request again, after a cut-off start, keeps one slot at a cap of 1", async () => {
    const s = await setup();
    s.boxEnv.DEVD_BOX_MAX_CHILDREN = "1";
    expect((await s.start()).code).toBe(EXIT_OK);
    // The row is gone but the unit and its slot remain, as after a start cut off before the row.
    s.inStore((st) => st.deleteSession(A));
    const again = await s.start();
    expect(again.code).toBe(EXIT_OK);
    expect(slotFiles(s)).toHaveLength(1);
  });
  test("a resume at the cap is refused with box-full; with room it holds a slot with the server pid", async () => {
    const s = await setup();
    await s.start();
    expect((await s.cli(["stop", A])).code).toBe(EXIT_OK);
    s.boxEnv.DEVD_BOX_MAX_CHILDREN = "1";
    mkdirSync(join(s.box.dir, "slots"), { recursive: true });
    writeFileSync(join(s.box.dir, "slots", "other.1"), "other\n4321\n");
    s.box.ports.alive.add(4321);
    const refused = await s.cli(["resume", A, "--message", "again"]);
    expect(refused.code).toBe(EXIT_FAIL);
    expect(refused.err).toContain("box-full: box full: 1/1: other");
    expect(s.fake.resumes).toHaveLength(0);
    expect(slotFiles(s)).toEqual(["other.1"]);

    s.box.ports.alive.delete(4321);
    s.box.ports.servers.set(A, 6161);
    s.box.ports.alive.add(6161);
    expect((await s.cli(["resume", A, "--message", "again"])).code).toBe(EXIT_OK);
    const files = slotFiles(s).filter((f) => f !== "other.1");
    expect(files).toHaveLength(1);
    expect(lines(s, files[0] ?? "")).toEqual(["eng:A-1", "6161"]);
  });

  test("a resume the runner refuses leaves no slot", async () => {
    const s = await setup();
    await s.start();
    await s.cli(["stop", A]);
    s.fake.failingResumes = 1;
    expect((await s.cli(["resume", A, "--message", "again"])).code).toBe(EXIT_FAIL);
    expect(slotFiles(s)).toEqual([]);
  });

  test("a start whose pid cannot be read and whose session cannot be stopped fails closed: no slot", async () => {
    const s = await setup();
    // The real pid reads and the real runner's stop, over one exec that records every
    // request and fails them all (the status check after a stop says the unit is up).
    const requests: RunRequest[] = [];
    const exec = async (req: RunRequest) => {
      requests.push(req);
      const up = req.cmd === "systemctl" && req.args?.[1] === "is-active";
      return ok({
        pid: 1,
        exitCode: up ? 0 : 1,
        signal: null,
        timedOut: false,
        stdout: up ? "active\n" : "",
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    };
    const logger = new MemoryLogger(s.clock);
    // A Linux box: the session runs in a systemd unit, so the second pid read asks the unit.
    // macOS has no unit and stops after the tmux read.
    s.box.ports.serverPid = hostSlotPorts({
      clock: s.clock,
      logger,
      env: {},
      exec,
      platform: "linux",
    }).serverPid;
    // An empty process directory: macOS has no /proc, and the host's processes are not this
    // test's, so each stop lists none.
    const procDir = join(tempDir(), "proc");
    mkdirSync(procDir);
    const real = createClaudeRunner({
      clock: s.clock,
      logger,
      lockDir: tempDir(),
      model: "claude-opus-5-5",
      env: {},
      exec,
      procDir,
    });
    s.fake.stop = (session) => real.stop(session);
    // The session the real runner starts has its unit as its handle.
    const start = s.fake.start.bind(s.fake);
    s.fake.start = async (spec) => {
      const started = await start(spec);
      return started.ok
        ? ok({ ...started.value, handle: `devd-session-${started.value.sessionId}` })
        : started;
    };

    const res = await s.start();

    expect(res.code).toBe(EXIT_FAIL);
    const body = reply(res.out);
    expect(body.result).toBe("failed");
    expect(body.reason).toContain("could not read the pid of the tmux server");
    expect(body.reason).toContain("the session is still running and holds no slot");
    expect(body.reason).toContain("the session did not stop");
    // The two pid reads failed, then three stop requests, each on the session's own unit.
    const unit = `devd-session-${A}`;
    expect(s.inStore((st) => st.getSession(A)?.handle)).toBe(unit);
    const calls = requests.map((r) => `${r.cmd} ${(r.args ?? []).join(" ")}`);
    // The pid read, then one pane read before each of the three stops: an unreadable pane gets no exit command.
    expect(calls.filter((c) => c.startsWith("tmux "))).toHaveLength(4);
    expect(calls.filter((c) => c.includes("send-keys"))).toHaveLength(0);
    expect(calls.filter((c) => c.includes(" show -p MainPID "))).toHaveLength(1);
    expect(calls.filter((c) => c.includes(" stop "))).toEqual([
      `systemctl --user stop ${unit}`,
      `systemctl --user stop ${unit}`,
      `systemctl --user stop ${unit}`,
    ]);
    expect(s.inStore((st) => st.getSession(A)?.status)).toBe("running");
    // The starter's pid never stays in a slot: the slot is removed.
    expect(slotFiles(s)).toEqual([]);
  });

  test("a resume whose pid cannot be read and whose session cannot be stopped holds no slot", async () => {
    const s = await setup();
    await s.start();
    await s.cli(["stop", A]);
    s.fake.stops.length = 0;
    s.box.ports.noServer = true;
    s.fake.failingStops = 3;
    const res = await s.cli(["resume", A, "--message", "again"]);
    expect(res.out + res.err).toContain("holds no slot");
    expect(s.fake.stops).toEqual([A, A, A]);
    // The pid of the resume command never stays in a slot.
    expect(slotFiles(s)).toEqual([]);
  });
});

const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

/** Records existing local Engineers with matching live fake processes. */
async function fillHq(s: S, n: number) {
  for (let i = 1; i <= n; i++) {
    const card = `A-${i}`;
    const started = await s.fake.start({
      target: { role: "engineer", card: LinearId.parse(card) },
      cwd: s.repo.dir,
      rolePromptFile: join(s.home, "role.md"),
      firstMessage: "go",
      sessionId: uuid(i),
      env: {},
      tools: { mcpServers: {}, allowedTools: [] },
    });
    expect(started.ok).toBe(true);
    s.inStore((store) =>
      store.insertSession({
        session_id: uuid(i),
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p1",
        machine: "hq",
        runtime: "claude",
        handle: uuid(i),
        cwd: s.repo.dir,
        status: "running",
        started_at: 1,
      }),
    );
  }
  expect(
    s.inStore((store) => store.runningSessions().filter((r) => r.machine === "hq")),
  ).toHaveLength(n);
}

const fifth = (s: S, over: Record<string, unknown> = {}) =>
  s.start({ attempt: uuid(5), card: "A-5", ...over });

function publicSpawn(s: S, placedBy: "hq" | undefined) {
  const store = s.store();
  const deps: SpawnDeps = {
    store,
    runner: s.fake,
    clock: s.clock,
    logger: new MemoryLogger(s.clock),
    lockDir: s.lockDir,
    rolesDir: tempDir("roles-"),
  };
  const req: SpawnRequest = {
    target: { role: "engineer", card: LinearId.parse("A-5") },
    prompt: undefined,
    cwd: s.repo.dir,
    env: {},
    repo: s.repo.dir,
    project: "p1",
    // The public entry accepts this typed field and must discard it.
    placedBy,
  };
  return spawnSession(req, deps).finally(() => store.close());
}

describe("a worker start that HQ placed", () => {
  test("a fifth Engineer starts with 4 hq rows and no machines config", async () => {
    const s = await setup();
    await fillHq(s, 4);
    const res = await fifth(s);
    expect(res.code).toBe(EXIT_OK);
    expect(JSON.parse(res.out)).toMatchObject({ result: "started", name: "eng:A-5" });
    expect(s.inStore((st) => st.runningSessions().filter((r) => r.machine === "hq"))).toHaveLength(
      5,
    );
  });

  test("the worker start handler with placedBy unset refuses at 4 rows", async () => {
    const s = await setup();
    await fillHq(s, 4);
    const store = s.store();
    try {
      const res = await startWorker(
        StartRequest.parse(s.request({ attempt: uuid(5), card: "A-5" })),
        {
          store,
          runner: s.fake,
          clock: s.clock,
          logger: new MemoryLogger(s.clock),
          lockDir: s.lockDir,
          rolesDir: tempDir("roles-"),
        },
        () => null,
        {},
        undefined,
      );
      expect(res.code).toBe(EXIT_FAIL);
      expect(JSON.stringify(res.reply)).toContain("refused hq-full");
      expect(JSON.stringify(res.reply)).toContain("the limit is 4");
    } finally {
      store.close();
    }
  });

  test("the public spawn entry drops placedBy and still refuses hq-full", async () => {
    const s = await setup();
    await fillHq(s, 4);
    const res = await publicSpawn(s, "hq");
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected refusal");
    const text = describeSpawnError(res.error);
    expect(text).toContain("refused hq-full");
    expect(text).toContain("the limit is 4");
  });

  test("the spawn command has no placedBy flag or variable", async () => {
    const s = await setup({ inRepo: true });
    await fillHq(s, 4);
    s.boxEnv.DEVD_PLACED_BY = "hq";
    // The fixture's limit is 4 Engineers: a Max 20x plan on the fake probe's 8 cores and 32 GiB.
    s.inStore((st) => st.appendEvent("machine.plan", { plan: "max_20x", read_at: 1 }));
    s.inStore((st) => cacheLaunchCard(st, "A-5", 1_000_000));
    writeFileSync(
      join(s.home, ".devd", "config.json"),
      JSON.stringify({ claude_model: "claude-opus-5-5", projects: { p1: { repo: s.repo.dir } } }),
    );
    const flag = await s.cli([
      "spawn",
      "engineer",
      "--card",
      "A-5",
      "--project",
      "p1",
      "--placed-by",
      "hq",
    ]);
    expect(flag.code).not.toBe(EXIT_OK);
    expect(flag.err).toContain("Unknown option '--placed-by'");
    const env = await s.cli([
      "spawn",
      "engineer",
      "--card",
      "A-5",
      "--project",
      "p1",
      "--override",
      "--reason",
      "worker protocol fixture",
    ]);
    expect(env.code).toBe(EXIT_FAIL);
    expect(env.err).toContain("refused hq-full");
    expect(env.err).toContain("limit is 4");
    expect(s.inStore((st) => st.runningSessions().filter((r) => r.machine === "hq"))).toHaveLength(
      4,
    );
  });

  test("worker JSON rejects a caller-supplied placedBy", async () => {
    const s = await setup();
    await fillHq(s, 4);
    const res = await fifth(s, { placedBy: "hq" });
    expect(res.code).toBe(EXIT_USAGE);
    expect(JSON.parse(res.out).reason).toContain("placedBy");
    expect(s.inStore((st) => st.runningSessions().filter((r) => r.machine === "hq"))).toHaveLength(
      4,
    );
  });

  test("remote machine slots do not limit the local worker", async () => {
    const s = await setup();
    writeFileSync(
      join(s.home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        projects: { p1: { repo: s.repo.dir } },
        machines: { other: { slots: 1, ssh: { host: "other", user: "test", key: "/fake/key" } } },
      }),
    );
    await fillHq(s, 4);
    const res = await fifth(s);
    expect(res.code).toBe(EXIT_OK);
    expect(s.inStore((st) => st.runningSessions().filter((r) => r.machine === "hq"))).toHaveLength(
      5,
    );
  });

  test("a listed hq machine's slot limit still refuses", async () => {
    const s = await setup();
    writeFileSync(
      join(s.home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        projects: { p1: { repo: s.repo.dir } },
        machines: { hq: { slots: 8, engineers: true } },
      }),
    );
    await fillHq(s, 8);
    const res = await fifth(s, { attempt: uuid(9), card: "A-9" });
    expect(res.code).toBe(EXIT_FAIL);
    expect(JSON.parse(res.out).reason).toContain("hq: full");
  });

  test("a card with a live Engineer row is refused as a duplicate", async () => {
    const s = await setup();
    await fillHq(s, 1);
    const res = await s.start({ attempt: uuid(7), card: "A-1" });
    expect(res.code).toBe(EXIT_FAIL);
    expect(JSON.parse(res.out).reason).toContain("an Engineer already runs for card A-1");
  });
});
