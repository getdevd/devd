import { expect } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../src/cli/router.ts";
import { type Clock, FakeClock } from "../../src/core/clock.ts";
import { ok } from "../../src/core/result.ts";
import type { RunRequest } from "../../src/core/run.ts";
import type { NewSession } from "../../src/core/store.ts";
import { StartRequest } from "../../src/remote/start-request.ts";
import type { Transport } from "../../src/remote/transport.ts";
import { createClaudeRunner } from "../../src/sessions/claude/runner.ts";
import { createMacosRunner } from "../../src/sessions/macos/runner.ts";
import { hashSessionSecret } from "../../src/sessions/secret.ts";
import { engineerRepo } from "./engineer-repo.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { ran } from "./fake-transport.ts";
import { configuredWorker } from "./fake-worker.ts";
import { TEST_VERSION } from "./preflight.ts";
import { roomyWorker } from "./roomy-worker.ts";
import { passSpec, specPass } from "./spec-pass.ts";
import * as workerSetup from "./worker-setup.ts";

/**
 * The repo of these tests: `engineerRepo` with one `db-safety.ran` event of the test version
 * at the world's clock, so the first tick does not run the daily check and backup, as on a
 * second tick of the same day. The backup has its own tests (test/unit/tick/db-safety.test.ts).
 */
export async function tickSpawnRepo(files: Readonly<Record<string, string>> = {}) {
  const t = await engineerRepo(files);
  t.db((s) => s.appendEvent("db-safety.ran", { version: TEST_VERSION }));
  return t;
}

export type Repo = Awaited<ReturnType<typeof engineerRepo>>;

export type SpawnOut = { exitCode: number; stdout: string; stderr: string };

type Called = { argv: readonly string[]; cwd: string; code: number; err: string };

/** Runs `devd tick`; each nested spawn goes through `main` in its own cwd and is recorded. */
export function recorded(
  t: Repo,
  run?: (argv: readonly string[], cwd: string) => Promise<SpawnOut>,
) {
  const called: Called[] = [];
  async function tick() {
    const { deps } = t.depsOf();
    const code = await main(["tick"], {
      ...deps,
      tick: {
        seams: {
          worker: roomyWorker,
          spawn: async (argv, cwd) => {
            if (run) {
              const res = await run(argv, cwd);
              called.push({ argv, cwd, code: res.exitCode, err: res.stderr });
              return res;
            }
            const nested = t.depsOf(cwd);
            const exitCode = await main(argv, nested.deps);
            called.push({ argv, cwd, code: exitCode, err: nested.err() });
            return { exitCode, stdout: nested.out(), stderr: nested.err() };
          },
        },
      },
    });
    return code;
  }
  return { called, tick };
}

export const acts = (t: Repo) =>
  t.db((s) =>
    s.eventsOfKind("tick.act", "tick.error").map(
      (e): Record<string, unknown> => ({
        kind: e.kind,
        ...e.data,
      }),
    ),
  );

export async function world(
  options:
    | boolean
    | {
        beforeSpawn?: (argv: readonly string[]) => void;
        afterSpawn?: () => void;
        probeReply?: (
          reply: Awaited<ReturnType<Transport["exec"]>>,
          signal?: AbortSignal,
        ) => Promise<Awaited<ReturnType<Transport["exec"]>>>;
      } = {},
) {
  const hooks = typeof options === "boolean" ? {} : options;
  const fakeTimers = options === true;
  const h = await tickSpawnRepo();
  if (fakeTimers) h.clock.timer = FakeClock.prototype.timer.bind(h.clock);
  const observations: RunRequest[] = [];
  const lstart = readFileSync(join(import.meta.dir, "../fixtures/macos-lstart.txt"), "utf8").trim();
  const probeState = {
    unit: "active",
    pane: true,
    reply: "normal",
    os: "linux",
    failure: "",
    process: true,
    sessionId: "",
    secret: "12".repeat(32),
  };
  async function observe(req: RunRequest) {
    observations.push(req);
    if (probeState.failure === "error") throw new Error("unreadable command");
    if (probeState.failure === "timeout") return ok({ ...ran(0).value, timedOut: true });
    const answers = new Map([
      [
        "ps",
        ran(
          probeState.process ? 0 : 1,
          `${lstart} claude DEVD_SESSION_ID=${probeState.sessionId} DEVD_SESSION_SECRET=${probeState.secret}`,
        ),
      ],
      ["systemctl", ran(0, `${probeState.unit}\n`)],
      ["tmux", ran(probeState.pane ? 0 : 1, probeState.os === "macos" ? "321 0" : "")],
    ]);
    const answer = answers.get(req.cmd);
    if (!answer) throw new Error(`unexpected observation ${req.cmd}`);
    return answer;
  }
  const w = await workerSetup.setup({
    underSshd: () => true,
    runner: (deps) => {
      const factory = probeState.os === "macos" ? createMacosRunner : createClaudeRunner;
      const linux = factory({
        ...deps,
        exec: observe,
      });
      const probeLive = linux.probeLive;
      if (!probeLive) throw new Error("missing strict Linux capability");
      return Object.assign(w.fake, { probeLive });
    },
  });
  const second = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done" },
  ]);
  second.put(
    "B-1",
    "Todo",
    "Second project",
    "## Acceptance criteria\nC1 | kind: pre-merge | assert: Works.",
  );
  const { factory } = fakeFactory({ one: h.tracker, two: second });
  const path = join(h.repo.home, ".devd", "config.json");
  const original = JSON.parse(readFileSync(path, "utf8"));
  const config = {
    ...original,
    connections: { ...original.connections, two: { ...original.connections.one, team: "B" } },
    projects: { ...original.projects, p2: { repo: h.repo.dir, connection: "two" } },
    machines: {
      w1: {
        slots: 1,
        ssh: { host: "fake", user: "fake", key: "/fake" },
        repos: { p1: [w.repo.dir], p2: [w.repo.dir] },
      },
    },
  };
  writeFileSync(path, JSON.stringify(config));
  writeFileSync(
    join(w.home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: config.connections,
      projects: {
        p1: { repo: w.repo.dir, connection: "one" },
        p2: { repo: w.repo.dir, connection: "two" },
      },
    }),
  );
  h.db((s) => {
    passSpec(s, "A-1");
    passSpec(s, "A-2");
    specPass(s, "B-1", second.descriptions.get("B-1") ?? "", second.cards.get("B-1")?.title);
  });
  function liveTl(project: string) {
    const id =
      project === "p1"
        ? "10000000-0000-4000-8000-000000000001"
        : "10000000-0000-4000-8000-000000000002";
    h.db((store) =>
      store.insertSession({
        session_id: id,
        name: `tl:${project}`,
        role: "tl",
        card_id: null,
        project,
        machine: "hq",
        runtime: "claude",
        handle: id,
        cwd: h.repo.dir,
        status: "running",
        started_at: h.clock.now(),
        secret_hash: "a".repeat(64),
      }),
    );
    h.runner.statusOf.set(id, ok("running"));
    h.runner.panes.set(id, "live");
    Object.assign(h.runner, { probeLive: async () => ok(true) });
  }
  function remoteTl(project: string, macos = false, override: Partial<NewSession> = {}) {
    if (macos) probeState.os = "macos";
    const id =
      project === "p1"
        ? "20000000-0000-4000-8000-000000000001"
        : "20000000-0000-4000-8000-000000000002";
    const row: Omit<NewSession, "machine" | "cwd" | "started_at"> & { secret_hash: string } = {
      session_id: id,
      name: `tl:${project}`,
      role: "tl",
      card_id: null,
      project,
      runtime: "claude",
      handle: macos ? `devd-${id}` : `devd-session-${id}`,
      status: "running",
      secret_hash: macos ? hashSessionSecret(probeState.secret) : "a".repeat(64),
      ...override,
    };
    h.db((store) =>
      store.insertSession({ ...row, machine: "w1", cwd: h.repo.dir, started_at: h.clock.now() }),
    );
    w.inStore((store) =>
      store.insertSession({ ...row, machine: "hq", cwd: w.repo.dir, started_at: w.clock.now() }),
    );
    w.fake.statusOf.set(id, ok("running"));
    w.fake.panes.set(id, "live");
    if (macos) {
      probeState.sessionId = id;
      mkdirSync(w.lockDir, { recursive: true });
      writeFileSync(join(w.lockDir, `members-${id}-${row.secret_hash}`), `321 ${lstart}\n`);
    }
    return id;
  }
  let beforeSpawn: (() => Promise<void>) | undefined;
  let beforeStart: (() => Promise<void>) | undefined;
  let afterSpawn: (() => void) | undefined;
  const spawnArgs: string[][] = [];
  const spawnResults: SpawnOut[] = [];
  const starts: string[] = [];
  const requests: StartRequest[] = [];
  const reservations: string[] = [];
  let codexReady = false;
  async function workerRead(argv: readonly string[], stdin?: string) {
    if (argv[2] === "login" && codexReady) return ran(0, JSON.stringify({ logged_in: true }));
    if (argv[2] === "probe-live" && probeState.reply !== "normal")
      return probeState.reply === "old" ? ran(2, "", "unknown worker verb") : ran(0, "not-json");
    const res = await w.cli(argv.slice(1), stdin);
    return ran(res.code, res.out, res.err);
  }
  const transport: Transport = {
    async exec(machine, argv, opts) {
      expect(machine).toBe("w1");
      if (argv.join(" ") === "devd --version") return ran(0, `${TEST_VERSION}\n`);
      const set = configuredWorker(argv);
      if (set !== undefined) return set;
      if (argv.join(" ") === "devd worker start") {
        const request = StartRequest.parse(JSON.parse(opts.stdin ?? ""));
        starts.push(request.card);
        requests.push(request);
        const row = h.db((s) => s.getSession(request.attempt));
        expect(row).not.toBeNull();
        reservations.push(row?.card_id ?? "");
        await beforeStart?.();
        const res = await w.cli(["worker", "start"], opts.stdin);
        return ran(res.code, res.out, res.err);
      }
      if (argv[0] === "devd" && argv[1] === "worker") {
        const reply = await workerRead(argv, opts.stdin);
        return argv[2] === "probe-live" && hooks.probeReply
          ? hooks.probeReply(reply, opts.signal)
          : reply;
      }
      throw new Error(`unexpected transport: ${argv.join(" ")}`);
    },
  };
  const deps = (role = "tl") => ({
    ...h.depsOf(h.repo.dir, { DEVD_ROLE: role }).deps,
    tracker: factory,
    transport,
  });
  async function run(argv: string[], role = "tl") {
    let out = "";
    let err = "";
    const code = await main(argv, {
      ...deps(role),
      out: (s) => {
        out += s;
      },
      err: (s) => {
        err += s;
      },
    });
    return { code, out, err };
  }
  const set = (...args: string[]) => run(["config", "set", ...args]);
  const tick = async (
    clock?: Clock,
    httpGet?: (url: string) => Promise<{ status: number; body: string }>,
  ) => {
    const d = { ...deps(), ...(clock ? { clock } : {}) };
    let err = "";
    const code = await main(["tick"], {
      ...d,
      err: (s) => {
        err += s;
      },
      tick: {
        seams: {
          worker: roomyWorker,
          ...(httpGet ? { httpGet } : {}),
          spawn: async (argv, cwd) => {
            spawnArgs.push([...argv]);
            hooks.beforeSpawn?.(argv);
            await beforeSpawn?.();
            let stdout = "";
            let stderr = "";
            const exitCode = await main(argv, {
              ...d,
              cwd,
              out: (s) => {
                stdout += s;
              },
              err: (s) => {
                stderr += s;
              },
            });
            spawnResults.push({ exitCode, stdout, stderr });
            hooks.afterSpawn?.();
            afterSpawn?.();
            return { exitCode, stdout, stderr };
          },
        },
      },
    });
    return { code, err };
  };
  const rows = () => h.db((s) => s.listSessions());
  const acts = () =>
    h.db((s) => s.eventsOfKind("tick.act").filter((e) => e.data.action === "spawn"));
  const mutations = () => [...h.tracker.calls, ...second.calls].filter((c) => c.op === "setState");
  return {
    h,
    w,
    afterSpawn: (work: () => void) => {
      afterSpawn = work;
    },
    beforeStart: (work: () => Promise<void>) => {
      beforeStart = work;
    },
    beforeSpawn: (work: () => Promise<void>) => {
      beforeSpawn = work;
    },
    liveTl,
    remoteTl,
    probeState,
    observations,
    path,
    codexLoggedIn: () => {
      codexReady = true;
    },
    starts,
    requests,
    spawnArgs,
    spawnResults,
    reservations,
    second,
    set,
    tick,
    // A concurrent manual CLI has no tick-local automatic-fill context.
    manualRun: AsyncLocalStorage.bind(run),
    run,
    rows,
    acts,
    mutations,
  };
}

export async function none(t: Awaited<ReturnType<typeof world>>) {
  expect((await t.tick()).code).toBe(0);
  expect(t.spawnArgs).toEqual([]);
  expect(t.starts).toEqual([]);
  expect(t.reservations).toEqual([]);
  expect(t.w.fake.specs).toEqual([]);
  expect(t.h.runner.specs).toEqual([]);
  expect(t.rows().filter((row) => row.role === "engineer")).toEqual([]);
  expect(t.acts()).toEqual([]);
  expect(t.mutations()).toEqual([]);
}
