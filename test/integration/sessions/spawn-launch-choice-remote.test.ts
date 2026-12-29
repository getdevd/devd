/**
 * Extra tools and a chosen model on an Engineer placed on a worker: HQ sends them in the
 * start request, the worker stores them, and a worker resume and a relocation keep them.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { type RunOutput, type RunRequest, run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { type LifecycleDeps, resumeSession, targetOf } from "../../../src/sessions/lifecycle.ts";
import { createRelocator } from "../../../src/sessions/relocate.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import type { EngineerLaunch, SessionRunnerFactory } from "../../../src/sessions/runner.ts";
import { spawnLocked, spawnSession } from "../../../src/sessions/spawn.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { CHILD_START_HEADROOM_MS } from "../../helpers/budget.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { A, ENV, setup } from "../../helpers/worker-setup.ts";

// A start makes at most 6 git children and one worker start, each git child with the default deadline.
setDefaultTimeout(30_000);
const SSH = { host: "vm-1", user: "dev", key: "/home/u/.ssh/id_ed25519" };
const MODEL = "model-chosen";
const CARD = LinearId.parse("A-1");

const exited = (stdout: string): Result<RunOutput, never> =>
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

/** The production Claude runner over a fake systemd-run that keeps each claude argv. */
function launched(dir: string) {
  const seen: { argvs: string[][]; running: boolean } = { argvs: [], running: false };
  const fakeExec = async (req: RunRequest): Promise<Result<RunOutput, never>> => {
    const args = req.args ?? [];
    if (req.cmd === "systemctl") {
      if (args.includes("stop")) seen.running = false;
      return exited(args.includes("is-active") && seen.running ? "active\n" : "inactive\n");
    }
    if (req.cmd !== "systemd-run") return exited("");
    seen.argvs.push(args.slice(args.indexOf("claude") + 1));
    seen.running = true;
    return exited("active\n");
  };
  const factory: SessionRunnerFactory = (deps) =>
    createClaudeRunner({
      ...deps,
      env: { HOME: join(dir, "home") },
      exec: fakeExec,
      procDir: tempDir(),
    });
  return { seen, factory };
}

/** HQ deps whose machine "a" is the worker CLI, run in this process; `starts` holds each start's stdin. */
async function rig(stubCodex?: { nativeId?: string; loggedIn?: boolean; eligible?: boolean }) {
  const { seen, factory } = launched(tempDir());
  const w = await setup({ runner: factory, underSshd: () => true });
  // The worker resumes what headquarters admitted: its copy of the card holds the text that HQ sends.
  w.inStore((st) => specPass(st, "A-1", "D", "T"));
  const starts: string[] = [];
  const resumes: string[] = [];
  const logins: string[] = [];
  const sent: Record<string, string[]> = { login: logins, start: starts, resume: resumes };
  async function workerCommand(argv: readonly string[], stdin: string) {
    if (argv[1] === "worker") sent[argv[2] ?? ""]?.push(stdin);
    if (argv[2] === "login" && stubCodex !== undefined)
      return ran(0, JSON.stringify({ logged_in: stubCodex.loggedIn ?? true }));
    if (argv[2] === "start" && stubCodex !== undefined)
      return ran(
        0,
        JSON.stringify({
          result: "started",
          session_id: A,
          name: "eng:A-1",
          handle: "devd-unit",
          cwd: "/worker/worktree",
          branch: "devd/A-1",
          secret_hash: "a".repeat(64),
          native_session_id: stubCodex.nativeId,
        }),
      );
    const res = await w.cli(argv.slice(1), stdin);
    return ran(res.code, res.out, res.err);
  }
  const transport: Transport = {
    async exec(_machine, argv, opts) {
      if (argv[0] === "devd") return workerCommand(argv, opts.stdin ?? "");
      // The card branch is not on an origin here: its check passes and the worktree starts from HEAD.
      if (argv.includes("ls-remote") || argv.includes("fetch")) return ran(0, "", "");
      const mapped = argv.map((a) => (a === "origin/devd/A-1" ? "HEAD" : a));
      const done = await run(
        {
          cmd: mapped[0] ?? "true",
          args: mapped.slice(1),
          purpose: "test: a remote command on this host",
          // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
          timeoutMs: CHILD_START_HEADROOM_MS,
          env: childEnv(w.home, ENV),
        },
        { clock: new SupervisedClock(0), logger: new MemoryLogger(new FakeClock(0)) },
      );
      if (!done.ok) throw new Error("the remote command did not run");
      return ran(done.value.exitCode ?? 1, done.value.stdout, done.value.stderr);
    },
  };
  const client = workerClient(transport);
  const clock = new SupervisedClock(10_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const logger = new MemoryLogger(clock);
  const real = gitRunner({ clock, logger, env: ENV });
  const hqRunner = new FakeSessionRunner(async () => {
    throw new Error("no session runs on HQ in these tests");
  });
  const machines: NonNullable<Config["machines"]> = {
    a: {
      slots: 2,
      ssh: SSH,
      repos: { p1: [w.repo.dir] },
      ...(stubCodex !== undefined && stubCodex.eligible !== false
        ? { engineer_runners: ["codex"] }
        : {}),
    },
  };
  if (stubCodex !== undefined)
    machines["claude-only"] = { slots: 2, ssh: SSH, repos: { p1: [w.repo.dir] } };
  const lockDir = tempDir();
  const relocator = createRelocator({
    machines: { ...machines, full: { slots: 1, ssh: SSH, repos: { p1: ["/r/full"] } } },
    transport,
    worker: client,
    git: (req) =>
      req.args[0] === "ls-remote"
        ? Promise.resolve(ok({ exitCode: 0, stdout: "", stderr: "" }))
        : real({ ...req, args: req.args.map((a) => (a === "origin/devd/A-1" ? "HEAD" : a)) }),
    version: "1",
    cardText: () => ok({ connection: "one", title: "T", description: "D" }),
  });
  const life: LifecycleDeps = {
    store,
    runner: hqRunner,
    runnerFor: (machine) => runnerFor(machine, client, hqRunner),
    machines: { ...machines, full: { slots: 1, ssh: SSH, repos: { p1: ["/r/full"] } } },
    clock,
    lockDir,
    rolesDir: tempDir(),
    relocate: { ...relocator, reachable: async () => new Set(["a"]), oldWork: async () => [] },
  };
  const spawn = (
    choice: { verifier?: true; extraTools?: string[]; model?: string; launch?: EngineerLaunch } = {
      extraTools: ["Artifact"],
      model: MODEL,
    },
  ) =>
    spawnSession(
      {
        target: { role: "engineer", card: CARD },
        ...choice,
        prompt: undefined,
        makeBrief: async () => {
          specPass(store, CARD, "D", "T");
          return "Card A-1: T\n\nD";
        },
        cwd: "/hq/repo",
        env: {},
        sessionId: A,
        repo: "/hq/repo",
        project: "p1",
      },
      {
        store,
        runner: hqRunner,
        clock,
        logger,
        lockDir,
        rolesDir: tempDir(),
        machines,
        transport,
        worker: client,
      },
    );
  return { w, seen, logins, starts, resumes, store, life, spawn, machines, logger, worker: client };
}

/** The values of the list flag `name`, up to the next flag. */
function listOf(argv: readonly string[], name: string): string[] {
  const rest = argv.slice(argv.indexOf(name) + 1);
  const end = rest.findIndex((a) => a.startsWith("--"));
  return end === -1 ? rest : rest.slice(0, end);
}

function parts(argv: readonly string[] | undefined) {
  const a = argv ?? [];
  return {
    model: a[a.indexOf("--model") + 1],
    tools: listOf(a, "--tools"),
    denied: listOf(a, "--disallowedTools"),
  };
}

const CHOSEN = { extra_tools: ["Artifact"], launch_model: MODEL };

describe("a remote spawn with a choice", () => {
  test("sends the choice, the worker stores it, and a worker resume launches the same parts", async () => {
    const r = await rig();
    const res = await r.spawn();
    expect(res.ok).toBe(true);
    expect(r.starts).toHaveLength(1);
    expect(r.logins).toHaveLength(0);
    const sent = StartRequest.parse(JSON.parse(r.starts[0] ?? ""));
    expect(sent.extra_tools).toEqual(["Artifact"]);
    expect(sent.model).toBe(MODEL);
    // A Claude start on the built-in provider keeps the legacy wire shape: no launch key at all.
    expect(Object.keys(JSON.parse(r.starts[0] ?? ""))).not.toContain("launch");
    expect(r.store.getSession(A)).toMatchObject({ machine: "a", ...CHOSEN });
    expect(r.w.inStore((s) => s.getSession(A))).toMatchObject(CHOSEN);
    const first = parts(r.seen.argvs[0]);
    expect(first.model).toBe(MODEL);
    expect(first.tools).toContain("Artifact");
    expect(first.denied).not.toContain("Artifact");

    expect((await r.w.cli(["worker", "stop"], JSON.stringify({ session_id: A }))).code).toBe(0);
    r.store.recordSessionExit(A, null);
    const resumed = await resumeSession({ session: A, message: "again", env: {} }, r.life);
    expect(resumed.ok).toBe(true);
    expect(r.seen.argvs).toHaveLength(2);
    expect(parts(r.seen.argvs[1])).toEqual(first);
  });

  test("a Claude alias on another billing provider reaches the real worker and is stored there", async () => {
    const r = await rig();
    const launch: EngineerLaunch = { runner: "claude", provider: "bedrock" };
    const res = await r.spawn({ model: MODEL, launch });
    expect(res.ok).toBe(true);
    // No Codex login is checked and no native session is awaited for a Claude launch.
    expect(r.logins).toHaveLength(0);
    expect(StartRequest.parse(JSON.parse(r.starts[0] ?? "")).launch).toEqual(launch);
    const stored = { launch_runner: "claude", launch_provider: "bedrock", launch_model: MODEL };
    expect(r.store.getSession(A)).toMatchObject(stored);
    expect(r.w.inStore((s) => s.getSession(A))).toMatchObject(stored);
    expect(parts(r.seen.argvs[0]).model).toBe(MODEL);
    // A resume keeps the launch identity and the model.
    expect((await r.w.cli(["worker", "stop"], JSON.stringify({ session_id: A }))).code).toBe(0);
    r.store.recordSessionExit(A, null);
    expect((await resumeSession({ session: A, message: "again", env: {} }, r.life)).ok).toBe(true);
    expect(parts(r.seen.argvs[1]).model).toBe(MODEL);
    expect(r.w.inStore((s) => s.getSession(A))).toMatchObject(stored);
  });

  test("the built-in Claude identity is stored on the coordinator and kept off the wire", async () => {
    const r = await rig();
    const launch: EngineerLaunch = { runner: "claude", provider: "anthropic" };
    expect((await r.spawn({ model: MODEL, launch })).ok).toBe(true);
    expect(Object.keys(JSON.parse(r.starts[0] ?? ""))).not.toContain("launch");
    expect(r.store.getSession(A)).toMatchObject({
      launch_runner: "claude",
      launch_provider: "anthropic",
      launch_model: MODEL,
    });
  });

  test("the coordinator stores the native ID returned by a Codex worker", async () => {
    const nativeId = crypto.randomUUID();
    const r = await rig({ nativeId });
    const launch: NonNullable<StartRequest["launch"]> = { runner: "codex", provider: "openai" };
    const landed = (await r.w.repo.git(["rev-parse", "HEAD"])).trim();
    r.store.recordLandingEvent(CardId.parse(CARD), "one", landed, null);
    expect((await r.spawn({ verifier: true, model: MODEL, launch })).ok).toBe(true);
    expect(r.logins.map((body) => JSON.parse(body))).toEqual([{ runner: "codex" }]);
    expect(StartRequest.parse(JSON.parse(r.starts[0] ?? ""))).toMatchObject({
      verifier: true,
      launch,
    });
    expect(r.store.getSession(A)).toMatchObject({
      runtime: "remote",
      launch_runner: "codex",
      launch_provider: "openai",
      native_session_id: nativeId,
    });
  });

  test("a landed Codex verifier can start beside a retained Claude-only checkout", async () => {
    const r = await rig({ nativeId: crypto.randomUUID() });
    const launch: EngineerLaunch = { runner: "codex", provider: "openai" };
    const engineer = { runner: "claude", provider: "anthropic", model: "sonnet" };
    r.store.captureLeadPolicy(
      "p1",
      CARD,
      JSON.stringify({
        engineer,
        verifier: { ...launch, model: MODEL },
        reviewers: { default: [engineer] },
      }),
    );
    r.store.recordWorktree({
      card_id: CARD,
      machine: "claude-only",
      path: "/worker/retained",
      branch: "feature",
      created_at: r.life.clock.now(),
      retained: true,
    });
    r.store.recordLandingEvent(CardId.parse(CARD), "one", "c".repeat(40), null);
    expect((await r.spawn({ verifier: true, model: MODEL, launch })).ok).toBe(true);
    expect(r.store.getSession(A)).toMatchObject({
      machine: "a",
      launch_runner: "codex",
      launch_provider: "openai",
      launch_model: MODEL,
    });
    expect(StartRequest.parse(JSON.parse(r.starts[0] ?? ""))).toMatchObject({
      verifier: true,
      launch,
      model: MODEL,
    });
    expect(r.store.getWorktree(CARD, "claude-only")?.path).toBe("/worker/retained");
  });

  test("final admission refuses a worker whose Codex capability was removed after probing", async () => {
    const r = await rig({ nativeId: crypto.randomUUID() });
    const result = await spawnLocked(
      {
        target: { role: "engineer", card: CARD },
        launch: { runner: "codex", provider: "openai" },
        model: MODEL,
        prompt: "Run the assigned issue",
        cwd: "/hq/repo",
        env: {},
        repo: "/hq/repo",
        project: "p1",
        noHq: true,
        sessionId: A,
      },
      { ...r.life, machines: r.machines, worker: r.worker, logger: r.logger },
      new Set(["a", "claude-only"]),
      async () =>
        ok({
          engineer_runners: { codex: { home: "/codex" } },
          machines: {
            ...r.machines,
            a: { slots: 2, ssh: SSH, repos: { p1: [r.w.repo.dir] } },
          },
        }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { refusal: { detail: expect.stringContaining("no eligible codex worker") } },
    });
    expect(r.store.getSession(A)).toBeNull();
    expect(r.starts).toHaveLength(0);
  });

  test("Codex placement requires explicit worker eligibility", async () => {
    const r = await rig({ eligible: false });
    expect(
      await r.spawn({ model: MODEL, launch: { runner: "codex", provider: "openai" } }),
    ).toMatchObject({
      ok: false,
      error: { refusal: { detail: expect.stringContaining("no eligible codex worker") } },
    });
    expect(r.logins).toHaveLength(0);
    expect(r.starts).toHaveLength(0);
    expect(r.store.getSession(A)).toBeNull();
  });

  test("a signed-out Codex worker receives no start and the reservation is released", async () => {
    const r = await rig({ loggedIn: false });
    const launch: EngineerLaunch = { runner: "codex", provider: "openai" };
    expect(await r.spawn({ model: MODEL, launch })).toMatchObject({
      ok: false,
      error: { detail: expect.stringContaining("codex worker login is unavailable on a") },
    });
    expect(r.logins.map((body) => JSON.parse(body))).toEqual([{ runner: "codex" }]);
    expect(r.starts).toHaveLength(0);
    expect(r.store.getSession(A)).toBeNull();
  });

  test("a remote Codex resume retains its launch choice and rejects a model change", async () => {
    const r = await rig({ nativeId: crypto.randomUUID() });
    const launch: EngineerLaunch = { runner: "codex", provider: "openai" };
    expect((await r.spawn({ model: MODEL, launch })).ok).toBe(true);
    r.store.recordSessionExit(A, null);
    const row = r.store.getSession(A);
    if (row === null) throw new Error("missing Codex session");
    expect(targetOf(row)).toMatchObject({ model: MODEL, launch });
    expect(
      await resumeSession(
        {
          session: A,
          message: "continue",
          env: {},
          choice: { model: "other-model" },
        },
        r.life,
      ),
    ).toMatchObject({
      ok: false,
      error: { reason: "A Codex resume must keep the model recorded at launch" },
    });
    expect(r.resumes).toHaveLength(0);
  });

  test("a resume that names another runner is refused for a Codex and for an old Claude row", async () => {
    const r = await rig({ nativeId: crypto.randomUUID() });
    const codex: EngineerLaunch = { runner: "codex", provider: "openai" };
    expect((await r.spawn({ model: MODEL, launch: codex })).ok).toBe(true);
    r.store.recordSessionExit(A, null);
    const toClaude = await resumeSession(
      {
        session: A,
        message: "continue",
        env: {},
        choice: { model: MODEL, launch: { runner: "claude", provider: "anthropic" } },
      },
      r.life,
    );
    expect(toClaude).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("codex") },
    });
    expect(r.resumes).toHaveLength(0);

    // A row from before runners were stored has no runner and recovers as Claude.
    const old = await rig();
    expect((await old.spawn()).ok).toBe(true);
    expect(old.store.getSession(A)?.launch_runner).toBeUndefined();
    expect((await old.w.cli(["worker", "stop"], JSON.stringify({ session_id: A }))).code).toBe(0);
    old.store.recordSessionExit(A, null);
    const toCodex = await resumeSession(
      { session: A, message: "continue", env: {}, choice: { model: MODEL, launch: codex } },
      old.life,
    );
    expect(toCodex).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("claude") },
    });
    expect(old.seen.argvs).toHaveLength(1);
    const same = await resumeSession({ session: A, message: "again", env: {} }, old.life);
    expect(same.ok).toBe(true);
    expect(old.seen.argvs).toHaveLength(2);
  });

  test("a Codex start without a native ID stays unconfirmed", async () => {
    const r = await rig({});
    const result = await r.spawn({ model: MODEL, launch: { runner: "codex", provider: "openai" } });
    expect(result).toMatchObject({
      ok: false,
      error: {
        detail: expect.stringContaining("worker did not confirm the native Codex session ID"),
      },
    });
    expect(r.starts).toHaveLength(3);
    expect(r.store.getSession(A)).toMatchObject({ handle: "pending", launch_runner: "codex" });
  });

  test("a relocation sends the stored choice again", async () => {
    const r = await rig();
    const rows: [string, string][] = [
      [A, "A-1"],
      ["b", "B-1"],
    ];
    for (const [id, card] of rows)
      insertOpen(r.store, {
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p1",
        machine: "full",
        runtime: "remote",
        handle: "h",
        cwd: `/r/full/.devd/worktrees/${card}`,
        status: "running",
        started_at: 1,
        ...(id === A ? { extra_tools: ["Artifact"], launch_model: MODEL } : {}),
      });
    r.store.recordSessionExit(A, null);
    const res = await resumeSession({ session: A, message: undefined, env: {} }, r.life);
    expect(JSON.stringify(res)).toContain('"ok":true');
    expect(r.store.getSession(A)?.machine).toBe("a");
    expect(r.starts).toHaveLength(1);
    const sent = StartRequest.parse(JSON.parse(r.starts[0] ?? ""));
    expect(sent.extra_tools).toEqual(["Artifact"]);
    expect(sent.model).toBe(MODEL);
    expect(r.w.inStore((s) => s.getSession(A))).toMatchObject(CHOSEN);
    expect(parts(r.seen.argvs[0])).toMatchObject({ model: MODEL });
    expect(parts(r.seen.argvs[0]).tools).toContain("Artifact");
  });
});

describe("a remote resume with a choice", () => {
  test("sends the merged choice only when chosen; both rows keep it for later resumes", async () => {
    const r = await rig();
    expect((await r.spawn({})).ok).toBe(true);
    expect(parts(r.seen.argvs[0]).denied).toContain("Artifact");
    const stopAndEnd = async () => {
      expect((await r.w.cli(["worker", "stop"], JSON.stringify({ session_id: A }))).code).toBe(0);
      r.store.recordSessionExit(A, null);
    };
    await stopAndEnd();
    const resumed = await resumeSession(
      { session: A, message: "again", env: {}, choice: { extraTools: ["Artifact"] } },
      r.life,
    );
    expect(JSON.stringify(resumed)).toContain('"ok":true');
    expect(JSON.parse(r.resumes[0] ?? "")).toMatchObject({ extra_tools: ["Artifact"] });
    expect(r.store.getSession(A)?.extra_tools).toEqual(["Artifact"]);
    expect(r.w.inStore((s) => s.getSession(A))?.extra_tools).toEqual(["Artifact"]);
    const chosen = parts(r.seen.argvs[1]);
    expect(chosen.tools).toContain("Artifact");
    expect(chosen.denied).not.toContain("Artifact");

    await stopAndEnd();
    const plain = await resumeSession({ session: A, message: "more", env: {} }, r.life);
    expect(JSON.stringify(plain)).toContain('"ok":true');
    expect(JSON.parse(r.resumes[1] ?? "")).not.toHaveProperty("extra_tools");
    expect(parts(r.seen.argvs[2])).toEqual(chosen);
  });

  test("a relocation starts with the merged choice and both rows store it", async () => {
    const r = await rig();
    const rows: [string, string][] = [
      [A, "A-1"],
      ["b", "B-1"],
    ];
    for (const [id, card] of rows)
      insertOpen(r.store, {
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p1",
        machine: "full",
        runtime: "remote",
        handle: "h",
        cwd: `/r/full/.devd/worktrees/${card}`,
        status: "running",
        started_at: 1,
      });
    r.store.recordSessionExit(A, null);
    const res = await resumeSession(
      {
        session: A,
        message: undefined,
        env: {},
        choice: { extraTools: ["Artifact"], model: MODEL },
      },
      r.life,
    );
    expect(JSON.stringify(res)).toContain('"ok":true');
    expect(r.store.getSession(A)).toMatchObject({ machine: "a", ...CHOSEN });
    const sent = StartRequest.parse(JSON.parse(r.starts[0] ?? ""));
    expect(sent.extra_tools).toEqual(["Artifact"]);
    expect(sent.model).toBe(MODEL);
    expect(r.w.inStore((s) => s.getSession(A))).toMatchObject(CHOSEN);
    expect(parts(r.seen.argvs[0]).model).toBe(MODEL);
    expect(parts(r.seen.argvs[0]).tools).toContain("Artifact");
  });

  test("a session that already runs without the chosen tool is not taken as resumed", async () => {
    const r = await rig();
    expect((await r.spawn()).ok).toBe(true);
    const ask = (over: Record<string, unknown>) =>
      r.w.cli(["worker", "resume"], JSON.stringify({ session_id: A, message: "m", ...over }));
    const without = await ask({ extra_tools: ["WebSearch"] });
    expect(without.code).not.toBe(0);
    expect(without.out + without.err).toContain("already runs without the chosen tools WebSearch");
    const other = await ask({ model: "model-other" });
    expect(other.out + other.err).toContain("already runs without the chosen model model-other");
    const same = await ask({ extra_tools: ["Artifact"], model: MODEL });
    expect(same.code).toBe(0);
    expect(same.out).toContain("already-running");
    expect(r.seen.argvs).toHaveLength(1);

    // HQ lost the reply of an earlier resume: its row says gone while the worker runs.
    r.store.recordSessionExit(A, null);
    const res = await resumeSession(
      { session: A, message: "again", env: {}, choice: { extraTools: ["WebSearch"] } },
      r.life,
    );
    expect(res.ok).toBe(false);
    expect(r.store.getSession(A)?.extra_tools).toEqual(["Artifact"]);
    expect(r.w.inStore((s) => s.getSession(A))?.extra_tools).toEqual(["Artifact"]);
    expect(r.seen.argvs).toHaveLength(1);
  });

  test("a resume that fails stores no choice", async () => {
    const r = await rig();
    // The worker has no row for this session, so its resume fails.
    insertOpen(r.store, {
      session_id: A,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "a",
      runtime: "remote",
      handle: "h",
      cwd: r.w.repo.dir,
      status: "running",
      started_at: 1,
    });
    r.store.recordSessionExit(A, null);
    const res = await resumeSession(
      { session: A, message: "again", env: {}, choice: { extraTools: ["Artifact"], model: MODEL } },
      r.life,
    );
    expect(res.ok).toBe(false);
    expect(r.resumes).toHaveLength(1);
    expect(r.store.getSession(A)?.extra_tools).toBeUndefined();
    expect(r.store.getSession(A)?.launch_model).toBeUndefined();
    expect(r.seen.argvs).toHaveLength(0);
  });
});
