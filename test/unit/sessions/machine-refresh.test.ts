import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { checkSessions } from "../../../src/cli/poll.ts";
import { sessionsCommand } from "../../../src/cli/sessions.ts";
import { type Cancel, type Clock, FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import {
  type LifecycleDeps,
  recoverSessionsLocked,
  refreshSessions,
} from "../../../src/sessions/lifecycle.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SSH = (host: string) => ({ host, user: "dev", key: "/k" });
const provider = (
  instance: string,
): {
  kind: "gce";
  project: string;
  zone: string;
  instance: string;
  account: string;
  tailscale: boolean;
} => ({
  kind: "gce",
  tailscale: true,
  project: "p",
  zone: "z",
  instance,
  account: "a",
});
const MACHINES = {
  m1: { slots: 1, ssh: SSH("h1"), provider: provider("i1") },
  m2: { slots: 1, ssh: SSH("h2"), provider: provider("i2") },
  m3: { slots: 1, ssh: SSH("h3"), provider: provider("i3") },
};

const output = (stdout: string, exitCode = 0): RunOutput => ({
  pid: 1,
  exitCode,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 1,
});

type Mode = "running" | "stopped" | "hang" | "fail";

/** A transport whose machines answer worker status from a table; `hang` never answers. */
function fakeMachines(modes: Record<string, Mode>) {
  const statusCalls: string[] = [];
  const transport: Transport = {
    async exec(machine, argv, opts) {
      const verb = argv[2] ?? "";
      const id =
        z.looseObject({ session_id: z.string().optional() }).parse(JSON.parse(opts.stdin ?? "{}"))
          .session_id ?? "";
      if (verb === "status") statusCalls.push(machine);
      const mode = modes[machine] ?? "running";
      if (mode === "hang") return new Promise<never>(() => {});
      if (mode === "fail") return err<TransportError>({ kind: "unreachable", detail: "no route" });
      const reply: Record<string, unknown> = {
        status: { result: mode, session_id: id, name: "n", handle: "h", cwd: "/" },
        usage: { result: "ok", session_id: id, usage: null },
        buckets: { result: "ok", session_id: id, buckets: null },
        idle: { result: "ok", idle_s: null },
        activity: { result: "ok", session_id: id, quiet_s: 0, tool_running: null },
        // The worker's list is the record of its units: an ended unit is absent from it.
        live: { result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 },
      };
      return ok(output(JSON.stringify(reply[verb] ?? { result: "failed", reason: "unscripted" })));
    },
  };
  return { transport, statusCalls };
}

/** A fake tailscale and gcloud: counts calls, and answers from the given tables. */
function fakeCloud(
  opts: { active?: string[]; tailscaleFails?: boolean; gcloudFails?: () => boolean } = {},
) {
  const gcloud: string[] = [];
  const calls = { tailscale: 0, gcloud };
  const exec = async (req: RunRequest) => {
    if (req.cmd === "tailscale") {
      calls.tailscale++;
      if (opts.tailscaleFails === true) return ok(output("", 1));
      const Peer = Object.fromEntries(
        (opts.active ?? []).map((h, i) => [`k${i}`, { HostName: h, Online: true }]),
      );
      return ok(output(JSON.stringify({ Peer })));
    }
    const instance = (req.args ?? [])[3] ?? "";
    calls.gcloud.push(instance);
    if (opts.gcloudFails?.() === true) return ok(output("", 1));
    return ok(
      output(
        JSON.stringify({
          status: "RUNNING",
          networkInterfaces: [{ networkIP: "10.0.0.1", accessConfigs: [{ natIP: "1.2.3.4" }] }],
        }),
      ),
    );
  };
  return { exec, calls };
}

type NewRow = Parameters<Store["insertSession"]>[0];
type Seed = NewRow & { exit?: "done" };

function row(
  over: Partial<NewRow> & Pick<NewRow, "session_id" | "machine"> & { exit?: "done" },
): Seed {
  return {
    name: `eng:${over.session_id}`,
    role: "engineer",
    card_id: over.session_id.toUpperCase(),
    project: "p",
    runtime: "fake",
    handle: "h",
    cwd: "/",
    status: "running",
    started_at: 1,
    ...over,
  };
}

function seed(home: string, clock: Clock, rows: Seed[]) {
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", machines: MACHINES }),
  );
  const store = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  for (const { exit, ...r } of rows) {
    insertOpen(store.value, r);
    if (exit !== undefined) store.value.recordSessionExit(r.session_id, exit);
  }
  return store.value;
}

function cliDeps(
  home: string,
  clock: Clock,
  m: ReturnType<typeof fakeMachines>,
  cloud: ReturnType<typeof fakeCloud>,
  out: string[] = [],
): CliDeps {
  return {
    clock,
    env: { HOME: home },
    cwd: home,
    out: (t) => out.push(t),
    err: (t) => out.push(`ERR ${t}`),
    which: () => null,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
    transport: m.transport,
    exec: cloud.exec,
  };
}

const Printed = z.object({
  sessions: z.array(
    z.looseObject({
      session_id: z.string(),
      state: z.string(),
      machine_reachable: z.boolean().optional(),
    }),
  ),
});

/** A fake clock that counts the 5 s machine deadlines armed and still live. */
class DeadlineClock extends FakeClock {
  armed5000 = 0;
  live5000 = 0;
  override timer(ms: number, fn: () => void): Cancel {
    if (ms !== 5_000) return super.timer(ms, fn);
    this.armed5000++;
    this.live5000++;
    let open = true;
    const close = () => {
      if (!open) return;
      open = false;
      this.live5000--;
    };
    const cancel = super.timer(ms, () => {
      close();
      fn();
    });
    return () => {
      close();
      cancel();
    };
  }
}

/** Waits until all three deadlines are armed and only the hung machine's one is live. */
async function settled(clock: DeadlineClock): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (clock.armed5000 === 3 && clock.live5000 === 1) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(
    `machine checks did not settle: ${clock.armed5000} armed, ${clock.live5000} live`,
  );
}

const THREE = [
  row({ session_id: "s1", machine: "m1" }),
  row({ session_id: "s2", machine: "m2" }),
  row({ session_id: "s3", machine: "m3" }),
];

function stateOf(home: string, clock: Clock, id: string) {
  const store = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!store.ok) throw new Error("store");
  const status = store.value.getSession(id)?.status;
  store.value.close();
  return status;
}

/** Every module that `entries` reach by relative imports, the entries included. */
async function importClosure(root: string, entries: string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  const queue = [...entries];
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    if (seen.has(at)) continue;
    seen.add(at);
    const text = await Bun.file(join(root, at)).text();
    for (const m of text.matchAll(/from\s+"(\.[^"]+)"/g)) {
      const target = join(dirname(at), m[1] ?? "");
      if (await Bun.file(join(root, target)).exists()) queue.push(target);
    }
  }
  return seen;
}

describe("machine refresh", () => {
  test("a slow usage read does not block another session status", async () => {
    const home = tempDir();
    const clock = new FakeClock(1_000_000);
    const store = seed(home, clock, [
      row({ session_id: "s1", machine: "m1", card_id: "S-1" }),
      row({ session_id: "s2", machine: "m1", card_id: "S-2" }),
    ]);
    mkdirSync(join(home, "locks"), { recursive: true });
    let usageStarted = false;
    const base = fakeMachines({});
    const transport: Transport = {
      async exec(machine, argv, opts) {
        if (argv[2] === "usage") {
          usageStarted = true;
          return new Promise<never>(() => {});
        }
        return base.transport.exec(machine, argv, opts);
      },
    };
    const deps: LifecycleDeps = {
      store,
      runner: new StubRunner(),
      runnerFor: (machine) => runnerFor(machine, workerClient(transport), new StubRunner()),
      clock,
      lockDir: join(home, "locks"),
      rolesDir: join(home, "roles"),
      recoverSessions: false,
    };
    const pending = refreshSessions(deps, {}, { skipFinalUsage: true });
    for (let i = 0; i < 100 && !usageStarted; i++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    expect(usageStarted).toBe(true);
    clock.advance(5_000);
    const result = await pending;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.warnings).toContain("machine m1: usage not read within 5000 ms");
      expect(result.value.unreachable ?? []).toEqual([]);
      expect(result.value.unchecked ?? []).not.toContain("s1");
      expect(result.value.unchecked ?? []).not.toContain("s2");
      store.setIdleSince("s1", clock.now());
      store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:p",
        to: "eng:s1",
        text: "answer",
      });
      store.setIdleSince("s2", clock.now());
      store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:p",
        to: "eng:s2",
        text: "answer",
      });
      const delivered: string[] = [];
      await recoverSessionsLocked(
        {
          ...deps,
          recoverSessions: true,
          waitsDir: join(home, "waits"),
          typeInto: async (session) => {
            delivered.push(session.session_id);
            return null;
          },
        },
        {},
        null,
        () => true,
        new Set(result.value.unchecked),
        true,
      );
      expect(delivered).toEqual(["s1", "s2"]);
    }
    store.close();
  });

  test("devd sessions checks machines in parallel; a hung one keeps its state", async () => {
    const home = tempDir();
    const clock = new DeadlineClock(1_000_000);
    seed(home, clock, THREE).close();
    const m = fakeMachines({ m1: "hang", m2: "stopped", m3: "running" });
    const out: string[] = [];
    const run = sessionsCommand(["--json"], cliDeps(home, clock, m, fakeCloud(), out));
    await settled(clock);
    expect(stateOf(home, clock, "s2")).toBe("gone");
    clock.advance(4_999);
    expect(clock.live5000).toBe(1);
    expect(stateOf(home, clock, "s1")).toBe("running");
    clock.advance(1);
    expect(clock.live5000).toBe(0);
    const code = await run;
    expect(code).not.toBeNull();
    expect(code).toBe(0);
    expect(stateOf(home, clock, "s1")).toBe("running");
    expect(stateOf(home, clock, "s2")).toBe("gone");
    expect(stateOf(home, clock, "s3")).toBe("running");
    const printed = Printed.parse(JSON.parse(out.filter((l) => !l.startsWith("ERR")).join("")));
    const by = Object.fromEntries(printed.sessions.map((s) => [s.session_id, s]));
    expect(by.s1?.machine_reachable).toBe(false);
    expect(by.s2?.state).toBe("gone");
    expect(by.s3?.state).toBe("running");
    expect(by.s3?.machine_reachable).toBeUndefined();
  });

  test("one devd poll pass is bounded the same way and stores each pass's states", async () => {
    const home = tempDir();
    const clock = new DeadlineClock(1_000_000);
    seed(home, clock, THREE).close();
    const modes: Record<string, Mode> = { m1: "hang", m2: "running", m3: "running" };
    const m = fakeMachines(modes);
    const deps = cliDeps(home, clock, m, fakeCloud());
    let refreshes = 0;
    const counted: typeof refreshSessions = (d, env) => {
      refreshes++;
      return refreshSessions(d, env);
    };
    const pass = checkSessions(deps, { claude_model: "m", machines: MACHINES }, counted);
    await settled(clock);
    expect(m.statusCalls.filter((c) => c === "m2")).toHaveLength(1);
    expect(m.statusCalls.filter((c) => c === "m3")).toHaveLength(1);
    clock.advance(5_000);
    expect(await pass).not.toBeNull();
    expect(refreshes).toBe(1);
    expect(stateOf(home, clock, "s1")).toBe("running");
    // The hung machine answers from the second pass on.
    modes.m1 = "running";
    modes.m2 = "stopped";
    await checkSessions(deps, { claude_model: "m", machines: MACHINES }, counted);
    expect(refreshes).toBe(2);
    expect(stateOf(home, clock, "s2")).toBe("gone");
    expect(stateOf(home, clock, "s3")).toBe("running");
    modes.m3 = "stopped";
    await checkSessions(deps, { claude_model: "m", machines: MACHINES }, counted);
    expect(refreshes).toBe(3);
    expect(stateOf(home, clock, "s3")).toBe("gone");
    expect(stateOf(home, clock, "s1")).toBe("running");
    expect(m.statusCalls.filter((c) => c === "m1")).toHaveLength(3);
  });

  test("a machine is read by ssh only when it holds a running or blocked session", async () => {
    const home = tempDir();
    const clock = new FakeClock(1_000_000);
    const store = seed(home, clock, [
      row({ session_id: "g1", machine: "m1", status: "gone", started_at: 1 }),
      row({ session_id: "g2", machine: "m1", status: "gone", card_id: "G1", started_at: 2 }),
      row({ session_id: "b1", machine: "m2", status: "waiting-in-hook" }),
      row({ session_id: "d1", machine: "m3", status: "gone", exit: "done" }),
      row({ session_id: "r1", machine: "m3", status: "running", card_id: "R1" }),
    ]);
    const m = fakeMachines({});
    const lifecycle = (): LifecycleDeps => ({
      store,
      runner: new StubRunner(),
      runnerFor: (machine) => runnerFor(machine, workerClient(m.transport), new StubRunner()),
      clock,
      lockDir: join(home, "locks"),
      rolesDir: join(home, "roles"),
      recoverSessions: false,
    });
    mkdirSync(join(home, "locks"), { recursive: true });
    await refreshSessions(lifecycle());
    expect(m.statusCalls.filter((c) => c === "m1")).toHaveLength(0);
    expect(m.statusCalls.filter((c) => c === "m2")).toHaveLength(1);
    expect(m.statusCalls.filter((c) => c === "m3")).toHaveLength(1);
    store.close();

    // A machine with only a done session is not read at all.
    const home2 = tempDir();
    const store2 = seed(home2, clock, [
      row({ session_id: "d2", machine: "m3", status: "gone", exit: "done" }),
    ]);
    const m2 = fakeMachines({});
    mkdirSync(join(home2, "locks"), { recursive: true });
    await refreshSessions({
      store: store2,
      runner: new StubRunner(),
      runnerFor: (machine) => runnerFor(machine, workerClient(m2.transport), new StubRunner()),
      clock,
      lockDir: join(home2, "locks"),
      rolesDir: join(home2, "roles"),
      recoverSessions: false,
    });
    expect(m2.statusCalls).toHaveLength(0);
    store2.close();
  });

  test("--cached prints the stored state and calls no gcloud, tailscale or ssh", async () => {
    const home = tempDir();
    const clock = new FakeClock(1_000_000);
    const empty = fakeMachines({});
    const cloud = fakeCloud();
    const out: string[] = [];
    seed(home, clock, []).close();
    expect(
      await sessionsCommand(["--json", "--cached"], cliDeps(home, clock, empty, cloud, out)),
    ).toBe(0);
    expect(JSON.parse(out.join(""))).toEqual({ sessions: [] });

    const full = fakeMachines({});
    const store = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!store.ok) throw new Error("store");
    insertOpen(store.value, row({ session_id: "s1", machine: "m1" }));
    store.value.close();
    const out2: string[] = [];
    await sessionsCommand(["--json", "--cached"], cliDeps(home, clock, full, cloud, out2));
    const printed = Printed.parse(JSON.parse(out2.join("")));
    expect(printed.sessions.map((s) => [s.session_id, s.state])).toEqual([["s1", "running"]]);
    expect(full.statusCalls).toHaveLength(0);
    expect(cloud.calls.gcloud).toHaveLength(0);
    expect(cloud.calls.tailscale).toBe(0);
  });

  test("em.md uses the cached read and no hook source calls the refresh", async () => {
    const em = await Bun.file(join(import.meta.dir, "../../../roles/em.md")).text();
    expect(em).toContain("devd sessions --json --cached");
    expect(em).not.toMatch(/devd sessions --json(?! --cached)/);
    const root = join(import.meta.dir, "../../..");
    const hooks = ["hook-messages.ts", "hook.ts", "hook-gcloud.ts"].map((f) => `src/cli/${f}`);
    const seen = await importClosure(root, hooks);
    expect(hooks.every((h) => seen.has(h))).toBe(true);
    // A call of the refresh, not its definition or an import of the name.
    const call = /(?<!function\s)\b(refreshSessions|checkSessions)\s*\(/;
    const callers: string[] = [];
    for (const rel of seen) {
      const text = await Bun.file(join(root, rel)).text();
      if (call.test(text) || /\brefreshSessions\b\s*[,;)]/.test(text.replace(/import[^;]*;/g, "")))
        callers.push(rel);
    }
    expect(callers).toEqual([]);
  });
});

describe("machine reach", () => {
  async function reachLib() {
    const lib = await import("../../../src/machines/reach.ts").catch(() => null);
    expect(lib?.createReach).toBeDefined();
    if (lib === null) throw new Error("reach is missing");
    return lib;
  }
  const make = async (cloud: ReturnType<typeof fakeCloud>, clock: FakeClock) => {
    const { createReach } = await reachLib();
    return createReach({
      machines: MACHINES,
      clock,
      logger: new MemoryLogger(clock),
      exec: cloud.exec,
    });
  };

  test("the gcloud answer is cached 300 s per machine; a failed call is not cached", async () => {
    const clock = new FakeClock(0);
    let fail = false;
    const cloud = fakeCloud({ gcloudFails: () => fail, tailscaleFails: true });
    const reach = await make(cloud, clock);
    const both = async () => {
      const pass = reach.begin();
      await Promise.all([pass.read("m1"), pass.read("m2")]);
    };
    await both();
    expect(cloud.calls.gcloud).toHaveLength(2);
    clock.advance(299_000);
    await both();
    expect(cloud.calls.gcloud).toHaveLength(2);
    clock.advance(1_000);
    fail = true;
    await both();
    expect(cloud.calls.gcloud).toHaveLength(4);
    await both();
    expect(cloud.calls.gcloud).toHaveLength(6);
  });

  test("tailscale runs once per refresh; an active node needs no gcloud", async () => {
    const clock = new FakeClock(0);
    const cloud = fakeCloud({ active: ["h1"] });
    const pass = (await make(cloud, clock)).begin();
    const a = await pass.read("m1");
    const b = await pass.read("m2");
    expect(a.state).toBe("running");
    expect(b.source).toBe("cloud");
    expect(cloud.calls.tailscale).toBe(1);
    expect(cloud.calls.gcloud).toEqual(["i2"]);
  });

  test("when tailscale fails every node falls back to gcloud", async () => {
    const clock = new FakeClock(0);
    const cloud = fakeCloud({ tailscaleFails: true });
    const pass = (await make(cloud, clock)).begin();
    await Promise.all(["m1", "m2", "m3"].map((a) => pass.read(a)));
    expect(cloud.calls.gcloud.sort()).toEqual(["i1", "i2", "i3"]);
  });
});
