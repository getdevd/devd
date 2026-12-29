import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as spawnCli from "../../../src/cli/spawn.ts";
import { machineDeps } from "../../../src/cli/spawn.ts";
import { type Clock, FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err } from "../../../src/core/result.ts";
import { run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { localTransport, type Transport } from "../../../src/remote/transport.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import * as workerSetup from "../../helpers/worker-setup.ts";

/** The module is loaded inside each test, so a base without it fails by assertion. */
async function mod() {
  const m = await import("../../../src/remote/worker-project.ts").catch(() => null);
  expect(m?.ensureWorkerProject).toBeDefined();
  expect(m?.writeCommand).toBeDefined();
  return m;
}

async function ensureWorkerProject(
  t: Transport,
  req: Parameters<NonNullable<Awaited<ReturnType<typeof mod>>>["ensureWorkerProject"]>[1],
) {
  const m = await mod();
  if (m === null) throw new Error("module missing");
  return m.ensureWorkerProject(t, req);
}

async function sh(argv: string[], stdin?: string) {
  const clock = new FakeClock();
  const [cmd = "", ...args] = argv;
  const res = await run(
    // hygiene-allow real-deadline: a kill limit for a local shell that ends at once.
    { cmd, args, purpose: "test", timeoutMs: 5_000, ...(stdin === undefined ? {} : { stdin }) },
    { clock, logger: new MemoryLogger(clock) },
  );
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

function envOf(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
}

const SECRET = "lin_api_SECRET_VALUE_123";

const hqConfig = {
  connections: {
    lin: {
      kind: "linear",
      workspace: "w",
      team: "T",
      api_key_env: "LIN_KEY",
      api_key: SECRET,
      states: { ready: "r", in_progress: "i", in_review: "v", done: "d" },
    },
  },
  projects: { p1: { repo: "/hq/repo", connection: "lin" } },
};

/** A worker: its HOME holds the config and env file; a clone is made with git. */
async function rig(
  opts: {
    clone?: boolean;
    env?: string;
    envFile?: string;
    noEnv?: boolean;
    config?: object | null;
  } = {},
) {
  const home = tempDir();
  const clone = join(home, "clone");
  mkdirSync(join(home, ".devd"), { recursive: true });
  if (opts.clone !== false) {
    mkdirSync(clone);
    await sh(["git", "init", "-q", clone]);
  }
  const cfg = join(home, ".devd", "config.json");
  if (opts.config !== null) writeFileSync(cfg, JSON.stringify(opts.config ?? {}));
  if (opts.envFile !== undefined) writeFileSync(join(home, ".devd", "env"), opts.envFile);
  if (opts.noEnv !== true && (opts.envFile === undefined || opts.env !== undefined))
    writeFileSync(join(home, ".devd", "poll.env"), opts.env ?? `LIN_KEY=${SECRET}\n`);
  const clock = new FakeClock();
  const calls: string[][] = [];
  let beforeWrite: (() => void) | undefined;
  const local = localTransport({
    clock,
    logger: new MemoryLogger(clock),
    env: { ...envOf(), HOME: home },
  });
  const transport: Transport = {
    async exec(machine, argv, o) {
      calls.push([...argv]);
      if (argv[0] === "devd") return ran(0, TEST_VERSION);
      if (argv[2]?.includes("flock")) {
        const hook = beforeWrite;
        beforeWrite = undefined;
        hook?.();
      }
      return local.exec(machine, argv, o);
    },
  };
  return {
    home,
    clone,
    cfg,
    calls,
    transport,
    text: () => readFileSync(cfg, "utf8"),
    onWrite: (f: () => void) => {
      beforeWrite = f;
    },
    writes: () => calls.filter((c) => c[2]?.includes("flock")).length,
    req: (over: object = {}) => ({
      machine: "w1",
      project: "p1",
      repoPath: clone,
      hq: hqConfig,
      callMs: 5_000,
      ...over,
    }),
  };
}

describe("worker project setup", () => {
  test("omits the controller's staging settings and preserves the worker's own settings", async () => {
    const r = await rig();
    const hq = {
      ...hqConfig,
      projects: {
        p1: {
          ...hqConfig.projects.p1,
          verifier_staging: { secret_file: "/hq/sign-in", proof_tools: ["hq-staging-tool"] },
        },
      },
    };
    expect((await ensureWorkerProject(r.transport, r.req({ hq }))).ok).toBe(true);
    const worker = JSON.parse(r.text());
    expect(worker.projects.p1.verifier_staging).toBeUndefined();
    const local = { secret_file: "/worker/sign-in", proof_tools: ["worker-staging-tool"] };
    worker.projects.p1.verifier_staging = local;
    writeFileSync(r.cfg, JSON.stringify(worker));
    expect((await ensureWorkerProject(r.transport, r.req({ hq }))).ok).toBe(true);
    expect(JSON.parse(r.text()).projects.p1.verifier_staging).toEqual(local);
  }, 60_000);

  test("copies the project and connection, never the key value", async () => {
    const r = await rig();
    const res = await ensureWorkerProject(r.transport, r.req());
    expect(res.ok).toBe(true);
    const got = JSON.parse(r.text());
    expect(got.projects.p1).toEqual({ repo: r.clone, connection: "lin" });
    expect(got.connections.lin.api_key_env).toBe("LIN_KEY");
    expect(got.connections.lin.api_key).toBeUndefined();
    expect(r.text()).not.toContain(SECRET);
  }, 60_000);

  test("a worker entry with no usable repo path is refused and left unchanged", async () => {
    const full = {
      connections: { lin: { ...hqConfig.connections.lin, api_key: undefined } },
      projects: { p1: { repo: "/clone-elsewhere", connection: "lin" } },
    };
    const r = await rig({ config: full });
    const before = r.text();
    expect(await ensureWorkerProject(r.transport, r.req({ repoPath: null }))).toMatchObject({
      ok: false,
    });
    // The repo path of the worker's own entry is checked, not HQ's.
    expect(r.text()).toBe(before);
    expect(r.writes()).toBe(0);
  }, 60_000);

  test("a complete config with a real clone is not written", async () => {
    const r = await rig();
    writeFileSync(
      r.cfg,
      JSON.stringify({
        connections: { lin: { ...hqConfig.connections.lin, api_key: undefined } },
        projects: { p1: { repo: r.clone, connection: "lin" } },
      }),
    );
    const before = r.text();
    expect((await ensureWorkerProject(r.transport, r.req())).ok).toBe(true);
    expect(r.text()).toBe(before);
    expect(r.writes()).toBe(0);
  }, 60_000);

  test("a second named repository is added to the worker's entry; a named key is left alone", async () => {
    const r = await rig();
    const other = join(r.home, "other");
    mkdirSync(other);
    await sh(["git", "init", "-q", other]);
    const hq = {
      ...hqConfig,
      projects: {
        p1: {
          repo: "/hq/a",
          connection: "lin",
          repos: { a: { path: "/hq/a" }, b: { path: "/hq/b" } },
        },
      },
    };
    const first = r.req({ hq, repoKey: "a" });
    expect((await ensureWorkerProject(r.transport, first)).ok).toBe(true);
    expect(JSON.parse(r.text()).projects.p1.repos).toEqual({ a: { path: r.clone } });
    const second = r.req({ hq, repoKey: "b", repoPath: other });
    expect((await ensureWorkerProject(r.transport, second)).ok).toBe(true);
    const entry = JSON.parse(r.text()).projects.p1;
    expect(entry.repo).toBe(r.clone);
    expect(entry.repos).toEqual({ a: { path: r.clone }, b: { path: other } });
    // The key `a` is named: a start in another clone of it changes nothing.
    const before = r.text();
    expect(
      (await ensureWorkerProject(r.transport, r.req({ hq, repoKey: "a", repoPath: other }))).ok,
    ).toBe(true);
    expect(r.text()).toBe(before);
  }, 60_000);

  test("a key that is also the name of a one-repo project: added at the same checkout, left out at another", async () => {
    const r = await rig();
    const other = join(r.home, "other");
    mkdirSync(other);
    await sh(["git", "init", "-q", other]);
    const hq = {
      ...hqConfig,
      projects: {
        p1: {
          repo: "/hq/a",
          connection: "lin",
          repos: { a: { path: "/hq/a" }, b: { path: "/hq/b" } },
        },
      },
    };
    const worker = (b: string) => ({
      connections: hqConfig.connections,
      projects: {
        p1: { repo: r.clone, connection: "lin", repos: { a: { path: r.clone } } },
        b: { repo: b, connection: "lin" },
      },
    });
    writeFileSync(r.cfg, JSON.stringify(worker(other)));
    const req = r.req({ hq, repoKey: "b", repoPath: other });
    expect((await ensureWorkerProject(r.transport, req)).ok).toBe(true);
    expect(JSON.parse(r.text()).projects.p1.repos).toEqual({
      a: { path: r.clone },
      b: { path: other },
    });
    // The project `b` has another checkout: the key would name two, so nothing is written.
    const clash = JSON.stringify(worker(r.clone));
    writeFileSync(r.cfg, clash);
    expect((await ensureWorkerProject(r.transport, req)).ok).toBe(true);
    expect(r.text()).toBe(clash);
  }, 60_000);

  test("a project without its connection gets the connection only", async () => {
    const r = await rig();
    writeFileSync(
      r.cfg,
      JSON.stringify({ projects: { p1: { repo: r.clone, connection: "lin" } } }),
    );
    expect((await ensureWorkerProject(r.transport, r.req())).ok).toBe(true);
    const got = JSON.parse(r.text());
    expect(got.connections.lin.api_key_env).toBe("LIN_KEY");
    expect(got.projects.p1.repo).toBe(r.clone);
  }, 60_000);

  test("HQ without the project: error names the project, nothing is written", async () => {
    const r = await rig();
    const before = r.text();
    const res = await ensureWorkerProject(r.transport, r.req({ hq: {} }));
    expect(!res.ok && res.error).toContain("project p1");
    expect(r.text()).toBe(before);
    expect(r.writes()).toBe(0);
  }, 60_000);

  test("HQ project names a connection HQ lacks: the check after the copy names it", async () => {
    const r = await rig();
    const hq = { projects: hqConfig.projects };
    const res = await ensureWorkerProject(r.transport, r.req({ hq }));
    expect(!res.ok && res.error).toContain("connection lin");
    expect(r.writes()).toBe(0);
  }, 60_000);

  test("a copied connection with no key variable name fails the check after the copy", async () => {
    const r = await rig();
    const { api_key_env: _drop, ...noName } = hqConfig.connections.lin;
    const hq = { ...hqConfig, connections: { lin: noName } };
    const res = await ensureWorkerProject(r.transport, r.req({ hq }));
    expect(!res.ok && res.error).toContain("no key variable name");
    expect(r.writes()).toBe(0);
    expect(r.text()).toBe("{}");
  }, 60_000);

  test("a changed config is read again, merged, and keeps the other change", async () => {
    const r = await rig();
    r.onWrite(() => writeFileSync(r.cfg, JSON.stringify({ other: 1 })));
    expect((await ensureWorkerProject(r.transport, r.req())).ok).toBe(true);
    const got = JSON.parse(r.text());
    expect(got.other).toBe(1);
    expect(got.projects.p1.connection).toBe("lin");
    expect(r.writes()).toBe(2);
  }, 60_000);

  test("a second change names the race and launches nothing", async () => {
    const r = await rig();
    let n = 0;
    const again = () => {
      writeFileSync(r.cfg, JSON.stringify({ other: ++n }));
      r.onWrite(again);
    };
    r.onWrite(again);
    const res = await ensureWorkerProject(r.transport, r.req());
    expect(!res.ok && res.error).toContain("race");
    expect(JSON.parse(r.text())).toEqual({ other: 2 });
  }, 60_000);

  test("the write command fails when the file changed after the read", async () => {
    const dir = tempDir();
    const file = join(dir, "config.json");
    writeFileSync(file, '{"a":1}');
    const read = readFileSync(file, "utf8");
    writeFileSync(file, '{"a":2}');
    const m = await mod();
    if (m === null) throw new Error("module missing");
    const { writeCommand, writeInput } = m;
    const proc = await sh(writeCommand(file), writeInput(read, '{"b":1}'));
    expect(proc.exitCode).toBe(3);
    expect(readFileSync(file, "utf8")).toBe('{"a":2}');
    // And it writes when the bytes still match.
    const ok = await sh(writeCommand(file), writeInput('{"a":2}', '{"b":1}'));
    expect(ok.exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe('{"b":1}');
  }, 60_000);

  test("a missing clone names the repo path and writes nothing", async () => {
    const r = await rig({ clone: false });
    const before = r.text();
    const res = await ensureWorkerProject(r.transport, r.req());
    expect(!res.ok && res.error).toContain("repo path");
    expect(r.text()).toBe(before);
    expect(r.writes()).toBe(0);
  }, 60_000);

  test("a path with no clone, and a missing repo path, are named", async () => {
    const r = await rig();
    mkdirSync(join(r.home, "plain"));
    const a = await ensureWorkerProject(r.transport, r.req({ repoPath: join(r.home, "plain") }));
    expect(!a.ok && a.error).toContain("no clone");
    const b = await ensureWorkerProject(r.transport, r.req({ repoPath: null }));
    expect(!b.ok && b.error).toContain("repo path");
    expect(r.writes()).toBe(0);
  }, 60_000);

  test("a worker with neither env file is set up; no call names either file", async () => {
    const r = await rig({ noEnv: true });
    expect(existsSync(join(r.home, ".devd", "env"))).toBe(false);
    expect(existsSync(join(r.home, ".devd", "poll.env"))).toBe(false);
    const res = await ensureWorkerProject(r.transport, r.req());
    expect(res.ok).toBe(true);
    const sent = JSON.stringify(r.calls);
    expect(sent).not.toContain(".devd/env");
    expect(sent).not.toContain("poll.env");
  }, 60_000);
});

/** The format the worker clones held when the spawns were refused. */
const OLD = JSON.stringify({ agents: {}, test: ["t"], verify: { lint_cmd: "l" } });

describe("repo config copy", () => {
  const VALID = JSON.stringify({ lint: ["true"], test: ["true"], test_report: "r.xml" });
  const NEWER = JSON.stringify({ lint: ["true"], test: ["false"], test_report: "r.xml" });

  /** A worker whose home config is already complete, so the only write is the repo config's. */
  async function repoRig(worker: string | null, hq: string | null = VALID) {
    const r = await rig();
    expect((await ensureWorkerProject(r.transport, r.req())).ok).toBe(true);
    r.calls.length = 0;
    const file = join(r.clone, ".devd", "config.json");
    if (worker !== null) {
      mkdirSync(join(r.clone, ".devd"), { recursive: true });
      writeFileSync(file, worker);
    }
    const state = { hq };
    const isWrite = (c: readonly string[]) => c[2]?.includes("flock") === true && c[4] === file;
    let beforeWrite: (() => void | Promise<void>)[] = [];
    const t: Transport = {
      async exec(m, argv, o) {
        if (isWrite(argv)) await beforeWrite.shift()?.();
        return r.transport.exec(m, argv, o);
      },
    };
    return {
      r,
      t,
      file,
      state,
      text: () => (existsSync(file) ? readFileSync(file, "utf8") : null),
      writes: () => r.calls.filter(isWrite).length,
      touches: () => r.calls.filter((c) => c.includes(file)).length,
      onWrites: (...f: (() => void | Promise<void>)[]) => {
        beforeWrite = f;
      },
      req: (over: object = {}) => r.req({ repoConfig: () => state.hq, ...over }),
    };
  }

  /** A clock whose wait lets other work run. */
  function stepClock(
    onWait: (waits: number) => Promise<unknown> | undefined = () => undefined,
  ): Clock {
    let now = 0;
    let waits = 0;
    return {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
        await onWait(++waits);
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
      timer: () => () => {},
    };
  }

  test("an old-format worker file is replaced by HQ's bytes", async () => {
    const g = await repoRig(OLD);
    expect(await ensureWorkerProject(g.t, g.req())).toEqual({ ok: true, value: undefined });
    expect(g.text()).toBe(VALID);
    expect(g.writes()).toBe(1);
  }, 60_000);

  test("a clone with no repo config gets HQ's bytes", async () => {
    const g = await repoRig(null);
    expect((await ensureWorkerProject(g.t, g.req())).ok).toBe(true);
    expect(g.text()).toBe(VALID);
  }, 60_000);

  test("equal bytes send no write", async () => {
    const g = await repoRig(VALID);
    expect((await ensureWorkerProject(g.t, g.req())).ok).toBe(true);
    expect(g.writes()).toBe(0);
    expect(g.text()).toBe(VALID);
  }, 60_000);

  test("HQ with no repo config leaves the worker's file, and so does a request with no reader", async () => {
    const g = await repoRig(OLD, null);
    expect((await ensureWorkerProject(g.t, g.req())).ok).toBe(true);
    expect(g.writes()).toBe(0);
    expect(g.text()).toBe(OLD);
    g.r.calls.length = 0;
    expect((await ensureWorkerProject(g.t, g.r.req())).ok).toBe(true);
    expect(g.touches()).toBe(0);
  }, 60_000);

  test("the file goes to the request's clone, not to the clone the home config names", async () => {
    const g = await repoRig(null);
    const other = join(g.r.home, "other");
    mkdirSync(other);
    await sh(["git", "init", "-q", other]);
    const res = await ensureWorkerProject(g.t, g.req({ repoPath: other, repoKey: "second" }));
    expect(res.ok).toBe(true);
    expect(readFileSync(join(other, ".devd", "config.json"), "utf8")).toBe(VALID);
    expect(g.text()).toBeNull();
  }, 60_000);

  test("a request clone that is missing or not a clone is named and nothing is written", async () => {
    const g = await repoRig(null);
    const plain = join(g.r.home, "plain");
    mkdirSync(plain);
    for (const path of [join(g.r.home, "absent"), plain]) {
      const res = await ensureWorkerProject(g.t, g.req({ repoPath: path }));
      expect(!res.ok && res.error).toContain(path);
      expect(existsSync(join(path, ".devd", "config.json"))).toBe(false);
    }
    expect(g.r.calls.filter((c) => c[2]?.includes("flock")).length).toBe(0);
  }, 60_000);

  test("a clone in use keeps a valid file and loses an old-format one", async () => {
    const kept = await repoRig(NEWER);
    expect((await ensureWorkerProject(kept.t, kept.req({ cloneInUse: true }))).ok).toBe(true);
    expect(kept.writes()).toBe(0);
    expect(kept.text()).toBe(NEWER);

    const replaced = await repoRig(OLD);
    expect((await ensureWorkerProject(replaced.t, replaced.req({ cloneInUse: true }))).ok).toBe(
      true,
    );
    expect(replaced.text()).toBe(VALID);

    const free = await repoRig(NEWER);
    expect((await ensureWorkerProject(free.t, free.req({ cloneInUse: false }))).ok).toBe(true);
    expect(free.text()).toBe(VALID);
  }, 60_000);

  test("the worker file and HQ's file change under the write: HQ is read again", async () => {
    const g = await repoRig(OLD);
    g.onWrites(() => {
      writeFileSync(g.file, "{}");
      g.state.hq = NEWER;
    });
    expect((await ensureWorkerProject(g.t, g.req())).ok).toBe(true);
    expect(g.text()).toBe(NEWER);
    expect(g.writes()).toBe(2);
  }, 60_000);

  test("two changes under the write are the race refusal", async () => {
    const g = await repoRig(OLD);
    g.onWrites(
      () => writeFileSync(g.file, "{}"),
      () => writeFileSync(g.file, "[]"),
    );
    const res = await ensureWorkerProject(g.t, g.req());
    expect(!res.ok && res.error).toContain("(race); nothing was launched");
    expect(g.text()).toBe("[]");
  }, 60_000);

  test("a failed write names the machine and the file", async () => {
    const g = await repoRig(OLD);
    const t: Transport = {
      async exec(m, argv, o) {
        if (argv[2]?.includes("flock") && argv[4] === g.file) return ran(4);
        return g.r.transport.exec(m, argv, o);
      },
    };
    const res = await ensureWorkerProject(t, g.req());
    expect(!res.ok && res.error).toContain(`cannot write ${g.file} on w1: exit 4`);
    expect(g.text()).toBe(OLD);
  }, 60_000);

  test("an HQ read error refuses the spawn with its text and writes nothing", async () => {
    const g = await repoRig(OLD);
    const res = await ensureWorkerProject(
      g.t,
      g.req({
        repoConfig: () => {
          throw new Error("cannot read HQ's /hq/repo/.devd/config.json: EACCES");
        },
      }),
    );
    expect(!res.ok && res.error).toBe(
      "w1 is not set up for project p1: cannot read HQ's /hq/repo/.devd/config.json: EACCES",
    );
    expect(g.writes()).toBe(0);
  }, 60_000);

  /** Setup A is held at its write, after it read HQ's Y; HQ becomes X and setup B starts. */
  async function interleave(locked: boolean) {
    const X = VALID;
    const Y = NEWER;
    const g = await repoRig(X, Y);
    const lockDir = join(tempDir(), "locks");
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    let held: () => void = () => {};
    const atWrite = new Promise<void>((resolve) => (held = resolve));
    g.onWrites(async () => {
      held();
      await gate;
    });
    const at = (clock: Clock) => (locked ? { lockDir, clock } : undefined);
    const m = await mod();
    if (m === null) throw new Error("module missing");
    const a = m.ensureWorkerProject(g.t, g.req(), at(stepClock()));
    await atWrite;
    g.state.hq = X;
    const before = g.r.calls.length;
    let during = -1;
    // B waits on the lock; at its fifth wait the gate opens and B waits for A to end.
    const b = m.ensureWorkerProject(
      g.t,
      g.req(),
      at(
        stepClock((waits) => {
          if (waits < 5) return undefined;
          if (waits === 5) during = g.r.calls.length - before;
          open();
          return a;
        }),
      ),
    );
    if (!locked) {
      await b;
      open();
    }
    expect((await a).ok).toBe(true);
    expect(await b).toEqual({ ok: true, value: undefined });
    return { text: g.text(), during, X, Y };
  }

  test("a second setup of one machine waits, so an older HQ reading never wins", async () => {
    const r = await interleave(true);
    expect(r.during).toBe(0);
    expect(r.text).toBe(r.X);
  }, 60_000);

  test("without the lock the older HQ reading wins: the fault the lock removes", async () => {
    const r = await interleave(false);
    expect(r.text).toBe(r.Y);
  }, 60_000);

  test("a setup that cannot get the lock names the machine and sends no call", async () => {
    const g = await repoRig(OLD);
    const lockDir = join(tempDir(), "locks");
    mkdirSync(lockDir, { recursive: true });
    const holder = await acquireLock(
      join(lockDir, "worker-setup-w1.lock"),
      { timeoutMs: 0 },
      { clock: new FakeClock() },
    );
    if (!holder.ok) throw new Error(holder.error.kind);
    const m = await mod();
    if (m === null) throw new Error("module missing");
    const res = await m.ensureWorkerProject(g.t, g.req(), { lockDir, clock: stepClock() });
    holder.value.release();
    expect(!res.ok && res.error).toContain("w1 is not set up for project p1");
    expect(g.r.calls).toHaveLength(0);
    expect(g.text()).toBe(OLD);
  }, 60_000);
});

describe("setup program check", () => {
  const LOOKUP = ["sh", "-c", 'command -v -- "$1"', "sh"];
  const isLookup = (a: string[]) => a[0] === "sh" && a[2]?.startsWith("command -v");

  /** A worker whose `command -v` call is answered by a fake; the rest runs for real. */
  async function setupRig(setup: string[] | undefined, answer: "found" | "missing" | "error") {
    const r = await rig();
    const seen: string[][] = [];
    const t: Transport = {
      async exec(m, argv, o) {
        if (!isLookup([...argv])) return r.transport.exec(m, argv, o);
        seen.push([...argv]);
        if (answer === "error") return err({ kind: "timeout", timeoutMs: 1 });
        return ran(answer === "found" ? 0 : 1);
      },
    };
    const entry = { repo: r.clone, ...(setup === undefined ? {} : { setup }) };
    writeFileSync(r.cfg, JSON.stringify({ projects: { p1: entry } }));
    const hq = { projects: { p1: entry } };
    return { r, t, seen, run: () => ensureWorkerProject(t, r.req({ hq })) };
  }

  test("a program missing from the non-interactive PATH is refused", async () => {
    const s = await setupRig(["uv", "sync", "--frozen"], "missing");
    const res = await s.run();
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toContain("tool uv is not on the non-interactive PATH of w1");
    expect(s.seen).toEqual([[...LOOKUP, "uv"]]);
    // Nothing else ran on the worker after the clone check: the lookup is the only later call.
    const clone = s.r.calls.findIndex((c) => c.includes("rev-parse"));
    expect(clone).toBeGreaterThanOrEqual(0);
    expect(s.r.calls).toHaveLength(clone + 1);
    expect(s.r.writes()).toBe(0);
  }, 60_000);

  test("a found program passes, and the lookup argv holds no program text", async () => {
    const s = await setupRig(["uv", "sync", "--frozen"], "found");
    expect((await s.run()).ok).toBe(true);
    expect(s.seen).toEqual([["sh", "-c", 'command -v -- "$1"', "sh", "uv"]]);
    expect(s.seen[0]?.[2]).not.toContain("uv");
  }, 60_000);

  test("no setup command means no lookup", async () => {
    const s = await setupRig(undefined, "missing");
    expect((await s.run()).ok).toBe(true);
    expect(s.seen).toHaveLength(0);
  }, 60_000);

  test("a path word is not looked up", async () => {
    const s = await setupRig(["./scripts/bootstrap.sh"], "missing");
    expect((await s.run()).ok).toBe(true);
    expect(s.seen).toHaveLength(0);
  }, 60_000);

  test("a transport error names the machine and the error kind", async () => {
    const s = await setupRig(["uv"], "error");
    const res = await s.run();
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toContain("w1: timeout");
  }, 60_000);

  test("a missing clone is reported first and no lookup is made", async () => {
    const s = await setupRig(["uv"], "missing");
    const gone = { projects: { p1: { repo: join(s.r.home, "none"), setup: ["uv"] } } };
    writeFileSync(s.r.cfg, JSON.stringify(gone));
    const res = await s.run();
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toContain("repo path");
    expect(s.seen).toHaveLength(0);
  }, 60_000);
});

describe("spawn on a worker", () => {
  function spawnRig(rg: Awaited<ReturnType<typeof rig>>) {
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const clock = new FakeClock(5_000);
    const worker = fakeWorker([(req) => startedReply({ session_id: req.attempt })]);
    const requests: { readonly cloneInUse: boolean }[] = [];
    const deps: SpawnDeps = {
      store,
      runner: new StubRunner(),
      clock,
      logger: new MemoryLogger(clock),
      lockDir: tempDir(),
      rolesDir: tempDir(),
      machines: {
        hq: { slots: 4, engineers: false },
        w1: {
          slots: 4,
          ssh: { host: "h", user: "u", key: "/k" },
          // One clone listed for every slot: a second Engineer may share it.
          repos: { p1: [rg.clone, rg.clone, rg.clone, rg.clone] },
        },
      },
      transport: rg.transport,
      version: TEST_VERSION,
      worker,
      workerSetup: (request) => {
        requests.push(request);
        return ensureWorkerProject(rg.transport, { ...request, hq: hqConfig, callMs: 5_000 });
      },
    };
    const spawn = () =>
      spawnSession(
        {
          target: { role: "engineer", card: LinearId.parse("A-1") },
          prompt: undefined,
          cwd: tempDir(),
          env: {},
          repo: "/hq/repo",
          project: "p1",
        },
        deps,
      );
    return { worker, spawn, store, requests };
  }

  test("repairs the worker config, then launches", async () => {
    const rg = await rig();
    const s = spawnRig(rg);
    const res = await s.spawn();
    expect(res.ok).toBe(true);
    expect(s.worker.starts).toHaveLength(1);
    expect(JSON.parse(rg.text()).projects?.p1?.repo).toBe(rg.clone);
    s.store.close();
  }, 60_000);

  test("a failed repair is an error that names the part and launches nothing", async () => {
    const rg = await rig({ clone: false });
    const s = spawnRig(rg);
    const res = await s.spawn();
    expect(res.ok).toBe(false);
    expect(!res.ok && JSON.stringify(res.error)).toContain("repo path");
    expect(s.worker.starts).toHaveLength(0);
    expect(s.store.listSessions().filter((x) => x.role === "engineer")).toHaveLength(0);
    s.store.close();
  }, 60_000);

  test("a worker with neither env file launches the Engineer", async () => {
    const rg = await rig({ noEnv: true });
    const s = spawnRig(rg);
    const res = await s.spawn();
    const text = JSON.stringify(res);
    expect(res.ok).toBe(true);
    expect(s.worker.starts).toHaveLength(1);
    expect(text).not.toContain(".devd/env");
    expect(text).not.toContain("poll.env");
    s.store.close();
  }, 60_000);

  test("the clone is in use only for another live session on that machine in that clone", async () => {
    type Other = { machine: string; cwd: string; clone_root?: string } | null;
    const at = async (make: (clone: string) => Other) => {
      const rg = await rig();
      const s = spawnRig(rg);
      const other = make(rg.clone);
      if (other !== null)
        s.store.insertSession({
          session_id: "33333333-3333-4333-8333-333333333333",
          name: "eng:B-2",
          role: "engineer",
          card_id: "B-2",
          project: "p1",
          runtime: "fake",
          handle: "h",
          status: "running",
          started_at: 1,
          ...other,
        });
      expect((await s.spawn()).ok).toBe(true);
      s.store.close();
      return s.requests.map((r) => r.cloneInUse);
    };
    // The spawn's own reserved row is in the store and does not count.
    expect(await at(() => null)).toEqual([false]);
    expect(await at((c) => ({ machine: "w1", cwd: "/elsewhere", clone_root: c }))).toEqual([true]);
    expect(await at((c) => ({ machine: "w1", cwd: `${c}/.devd/worktrees/B-2` }))).toEqual([true]);
    expect(await at((c) => ({ machine: "w1", cwd: c }))).toEqual([true]);
    expect(await at((c) => ({ machine: "hq", cwd: c, clone_root: c }))).toEqual([false]);
    // A nested clone of its own does not hold the outer clone.
    expect(
      await at((c) => ({ machine: "w1", cwd: `${c}/vendor/b`, clone_root: `${c}/vendor/b` })),
    ).toEqual([false]);
    expect(await at((c) => ({ machine: "w1", cwd: `${c}-2`, clone_root: `${c}-2` }))).toEqual([
      false,
    ]);
  }, 60_000);
});

describe("repo config copy before a real worker start", () => {
  /** A real worker whose clone holds the old format; HQ's bytes are the valid file it had. */
  async function world() {
    const w = await workerSetup.setup();
    const file = join(w.repo.dir, ".devd", "config.json");
    const hqBytes = readFileSync(file, "utf8");
    writeFileSync(file, OLD);
    const clock = new FakeClock();
    const local = localTransport({
      clock,
      logger: new MemoryLogger(clock),
      env: { ...envOf(), HOME: w.home },
    });
    const t: Transport = {
      exec: async (m, argv, o) =>
        argv[0] === "devd" ? ran(0, TEST_VERSION) : local.exec(m, argv, o),
    };
    const copy = () =>
      ensureWorkerProject(t, {
        machine: "w1",
        project: "p1",
        repoPath: w.repo.dir,
        hq: { projects: { p1: { repo: w.repo.dir } } },
        callMs: 5_000,
        repoConfig: () => hqBytes,
      });
    const cards = () => w.inStore((s) => s.liveSessions().map((r) => r.card_id));
    return { w, file, hqBytes, copy, cards };
  }

  test("with no copy the worker's preflight refuses the start: unknown key", async () => {
    const x = await world();
    const res = await x.w.start();
    expect(res.code).not.toBe(0);
    expect(res.out + res.err).toContain("unknown key");
    expect(x.cards()).toEqual([]);
  }, 60_000);

  test("after the copy the same start passes preflight and the Engineer runs", async () => {
    const x = await world();
    expect(await x.copy()).toEqual({ ok: true, value: undefined });
    expect(readFileSync(x.file, "utf8")).toBe(x.hqBytes);
    const res = await x.w.start();
    expect(res.out + res.err).not.toContain("unknown key");
    expect(res.code).toBe(0);
    expect(x.cards()).toEqual(["A-1"]);
  }, 60_000);
});

describe("HQ's repo config bytes", () => {
  test("the project's repo, the named repo, null for no file, a throw for an unreadable one", () => {
    const one = tempDir();
    const two = tempDir();
    const none = tempDir();
    const put = (dir: string, text: string) => {
      mkdirSync(join(dir, ".devd"), { recursive: true });
      writeFileSync(join(dir, ".devd", "config.json"), text);
    };
    put(one, "ONE");
    put(two, "TWO");
    const config = Config.parse({
      claude_model: "claude-opus-5-5",
      projects: {
        p1: { repo: one },
        p2: { repo: none, repos: { second: { path: two } } },
        p3: { repo: none },
      },
    });
    // Read through the namespace, so a base without the function fails by assertion.
    const { hqRepoConfig } = spawnCli;
    expect(hqRepoConfig).toBeDefined();
    expect(hqRepoConfig(config, "p1", undefined)).toBe("ONE");
    expect(hqRepoConfig(config, "p2", "second")).toBe("TWO");
    expect(hqRepoConfig(config, "p3", undefined)).toBeNull();
    mkdirSync(join(none, ".devd", "config.json"), { recursive: true });
    expect(() => hqRepoConfig(config, "p3", undefined)).toThrow(
      `cannot read HQ's ${join(none, ".devd", "config.json")}`,
    );
  });
});

describe("the CLI's worker setup carries HQ's repo config", () => {
  const HQ_BYTES = JSON.stringify({ lint: ["true"], test: ["true"], test_report: "r.xml" });
  const OTHER = JSON.stringify({ lint: ["true"], test: ["false"], test_report: "r.xml" });

  /** `machineDeps` over a real HQ home and repo; the worker is the rig's local home. */
  async function cliRig(repoKey: string | undefined) {
    const r = await rig();
    const hqHome = tempDir();
    const hqRepo = tempDir();
    mkdirSync(join(hqRepo, ".devd"));
    writeFileSync(join(hqRepo, ".devd", "config.json"), HQ_BYTES);
    const project =
      repoKey === undefined
        ? { repo: hqRepo }
        : { repo: tempDir(), repos: { [repoKey]: { path: hqRepo } } };
    writeFileSync(
      join(hqHome, "config.json"),
      JSON.stringify({ ...hqConfig, projects: { p1: { ...project, connection: "lin" } } }),
    );
    const config = Config.parse({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 1 } },
      projects: { p1: project },
    });
    const clock = new FakeClock();
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const refuse = (what: string) => () => {
      throw new Error(`no ${what}`);
    };
    const deps: CliDeps = {
      clock,
      env: {},
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: refuse("tracker"),
      reviewer: refuse("reviewer"),
      verifyResults: refuse("results"),
      runner: refuse("runner"),
      codeHost: refuse("code host"),
      git: refuse("git"),
      readStdin: async () => "",
      transport: r.transport,
      version: TEST_VERSION,
    };
    const md = machineDeps(config, {
      store: opened.value,
      logger: new MemoryLogger(clock),
      home: hqHome,
      deps,
    });
    const file = join(r.clone, ".devd", "config.json");
    mkdirSync(join(r.clone, ".devd"));
    return {
      file,
      text: () => readFileSync(file, "utf8"),
      setup: async (cloneInUse: boolean) => {
        if (md.workerSetup === undefined) throw new Error("no worker setup");
        return md.workerSetup({
          machine: "w1",
          project: "p1",
          repoKey,
          repoPath: r.clone,
          cloneInUse,
        });
      },
    };
  }

  for (const repoKey of [undefined, "second"]) {
    test(`${repoKey ?? "the default"} repository: an old-format worker file gets HQ's bytes`, async () => {
      const c = await cliRig(repoKey);
      writeFileSync(c.file, OLD);
      expect(await c.setup(false)).toEqual({ ok: true, value: undefined });
      expect(c.text()).toBe(HQ_BYTES);
    }, 60_000);
  }

  test("a valid file of a clone in use is kept; the same file of a free clone is replaced", async () => {
    const c = await cliRig(undefined);
    writeFileSync(c.file, OTHER);
    expect((await c.setup(true)).ok).toBe(true);
    expect(c.text()).toBe(OTHER);
    expect((await c.setup(false)).ok).toBe(true);
    expect(c.text()).toBe(HQ_BYTES);
  }, 60_000);
});
