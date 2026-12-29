/**
 * A resume of an Engineer on a worker whose conversation file is gone: the worker refuses
 * with its own kind, HQ asks again in a new conversation, and the worker launches it with a
 * first message that says so. The worker CLI runs in process with the real Claude runner on a
 * fake systemd-run.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { type RunOutput, type RunRequest, run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { createRelocator } from "../../../src/sessions/relocate.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import type { SessionRunnerFactory } from "../../../src/sessions/runner.ts";
import { spawnSession } from "../../../src/sessions/spawn.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { CHILD_START_HEADROOM_MS } from "../../helpers/budget.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { A, ENV, setup } from "../../helpers/worker-setup.ts";

setDefaultTimeout(30_000);
const Sent = z.looseObject({
  conversation_id: z.string().optional(),
  conversation_gone: z.boolean().optional(),
});
const SSH = { host: "vm-1", user: "dev", key: "/home/u/.ssh/id_ed25519" };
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
function launched(home: string) {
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
    createClaudeRunner({ ...deps, env: { HOME: home }, exec: fakeExec, procDir: tempDir() });
  return { seen, factory };
}

/** A remote command of HQ run on this host; the card branch is not on an origin here, so its check passes. */
async function onThisHost(argv: readonly string[], home: string) {
  if (argv.includes("ls-remote") || argv.includes("fetch")) return ran(0, "", "");
  const mapped = argv.map((a) => (a === "origin/devd/A-1" ? "HEAD" : a));
  const done = await run(
    {
      cmd: mapped[0] ?? "true",
      args: mapped.slice(1),
      purpose: "test: a remote command on this host",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: CHILD_START_HEADROOM_MS,
      env: childEnv(home, ENV),
    },
    { clock: new SupervisedClock(0), logger: new MemoryLogger(new FakeClock(0)) },
  );
  if (!done.ok) throw new Error("the remote command did not run");
  return ran(done.value.exitCode ?? 1, done.value.stdout, done.value.stderr);
}

/** HQ deps whose machine "a" is the worker CLI run in this process, with one Engineer started on it. */
async function rig() {
  const home = join(tempDir(), "home");
  const projects = join(home, ".claude", "projects");
  mkdirSync(projects, { recursive: true });
  const { seen, factory } = launched(home);
  const w = await setup({ runner: factory, underSshd: () => true });
  w.inStore((st) => specPass(st, "A-1", "D", "T"));
  const requests: Record<string, string[]> = {};
  const transport: Transport = {
    async exec(_machine, argv, opts) {
      if (argv[0] === "devd") {
        if (argv[1] === "worker") {
          const verb = argv[2] ?? "";
          requests[verb] = [...(requests[verb] ?? []), opts.stdin ?? ""];
        }
        const res = await w.cli(argv.slice(1), opts.stdin ?? "");
        return ran(res.code, res.out, res.err);
      }
      return onThisHost(argv, w.home);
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
    a: { slots: 2, ssh: SSH, repos: { p1: [w.repo.dir] } },
  };
  const lockDir = tempDir();
  const relocator = createRelocator({
    machines,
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
    machines,
    clock,
    lockDir,
    rolesDir: tempDir(),
    relocate: { ...relocator, reachable: async () => new Set(["a"]), oldWork: async () => [] },
  };
  const started = await spawnSession(
    {
      target: { role: "engineer", card: CARD },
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
  expect(started.ok).toBe(true);
  expect((await w.cli(["worker", "stop"], JSON.stringify({ session_id: A }))).code).toBe(0);
  store.recordSessionExit(A, null);
  return { w, seen, store, life, requests, projects };
}

describe("a resume on a worker", () => {
  test("whose conversation file is gone starts a new conversation with no refusal", async () => {
    const r = await rig();
    const res = await resumeSession({ session: A, message: "carry on", env: {} }, r.life);
    expect(res.ok).toBe(true);
    // The first start, then the resume the worker refused with nothing started, then the new conversation.
    expect(r.seen.argvs).toHaveLength(2);
    const second = r.seen.argvs[1] ?? [];
    expect(second[0]).toBe("--session-id");
    const fresh = second[1] ?? "";
    expect(fresh).toMatch(/^[0-9a-f-]{36}$/);
    expect(fresh).not.toBe(A);
    expect(second).not.toContain("--resume");
    // The worker keeps the first message of its last launch in a file the launch reads.
    const said = readFileSync(join(r.w.home, ".devd", "locks", `message-${A}`), "utf8");
    expect(said.toLowerCase()).toContain("earlier conversation is gone");
    expect(said).toContain("carry on");
    const sent = (r.requests.resume ?? []).map((t) => Sent.parse(JSON.parse(t)));
    expect(sent).toHaveLength(2);
    expect(sent[0]?.conversation_id).toBeUndefined();
    expect(sent[1]?.conversation_id).toBe(fresh);
    expect(sent[1]?.conversation_gone).toBe(true);
    expect(r.store.getSession(A)).toMatchObject({ machine: "a", conversation_id: fresh });
    expect(r.store.resumeBackoff(A)?.refusals ?? 0).toBe(0);
  });

  test("whose conversation file is there continues the stored conversation", async () => {
    const r = await rig();
    const dir = join(r.projects, "-worktree");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${A}.jsonl`), "{}\n");
    const res = await resumeSession({ session: A, message: "carry on", env: {} }, r.life);
    expect(res.ok).toBe(true);
    expect(r.seen.argvs).toHaveLength(2);
    expect(r.seen.argvs[1]?.slice(0, 2)).toEqual(["--resume", A]);
    expect(r.requests.resume).toHaveLength(1);
  });
});
