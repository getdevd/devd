import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realCliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { ensureRunning } from "../../../src/machines/ensure.ts";
import type { MachineProvider, ProviderError } from "../../../src/machines/types.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import { type LifecycleDeps, recoverFor } from "../../../src/sessions/lifecycle.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import { type DevdExec, FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000a2";
const MIN = 60_000;
const SSH = { host: "vm-1", user: "dev", key: "/k" };
const GCE: ProviderConfig = { kind: "gce", project: "p", zone: "z", instance: "w1", account: "a" };
const noDevd: DevdExec = async () => {
  throw new Error("never runs devd");
};
type Resume = Awaited<ReturnType<WorkerClient["resume"]>>;
type Status = Awaited<ReturnType<WorkerClient["status"]>>;
const resumed: Resume = ok({
  result: "resumed",
  session_id: ID,
  name: "n",
  secret_hash: "a".repeat(64),
});
const unit = (result: "running" | "stopped"): Status =>
  ok({ result, session_id: ID, name: "n", handle: "h", cwd: "/" });

function rig(
  opts: {
    slots?: number;
    withProvider?: boolean;
    answers?: Parameters<typeof sequencedTransport>[0];
  } = {},
) {
  const clock = new SupervisedClock(10 * MIN);
  const dbPath = join(tempDir(), "d.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("store");
  let store = opened.value;
  const calls: string[] = [];
  /** Spawn intents held on w1 each time the machine or the runner is used. */
  const seen: string[] = [];
  /** The first message each runner resume was given. */
  const prompts: string[] = [];
  const intents = () => store.activeSpawnIntents("w1").length;
  const watch = (s: Store) => {
    const mark = s.markSessionResumed.bind(s);
    s.markSessionResumed = (id) => {
      seen.push(`mark:${intents()}`);
      return mark(id);
    };
  };
  watch(store);
  const reports: string[] = [];
  const state: {
    startResult: Result<void, ProviderError>;
    resume: Resume;
    status: Status;
    cloud: "stopped" | "running";
    activity: { quiet_s: number; tool_running: boolean };
    onResume: () => Promise<void>;
  } = {
    startResult: ok(undefined),
    resume: resumed,
    status: unit("stopped"),
    cloud: "stopped",
    activity: { quiet_s: 0, tool_running: false },
    onResume: async () => {},
  };
  const provider: MachineProvider = {
    async start() {
      calls.push("start");
      seen.push(`start:${intents()}`);
      return state.startResult;
    },
    async stop() {
      calls.push("stop");
      return ok(undefined);
    },
    async identity() {
      return ok({ id: "x", probe: ["true"] });
    },
    async status() {
      return ok({ state: state.cloud, raw: state.cloud.toUpperCase() });
    },
  };
  let base = sequencedTransport(opts.answers ?? [ran(1), ran(0)], clock);
  const answer = (a: Parameters<typeof sequencedTransport>[0]) => {
    base = sequencedTransport(a, clock);
  };
  const transport: Transport = {
    exec: (...a) => {
      calls.push("probe");
      seen.push(`probe:${intents()}`);
      return base.exec(...a);
    },
  };
  const unused = async () => {
    throw new Error("not used by a resume");
  };
  const worker: WorkerClient = {
    start: unused,
    live: unused,
    pane: unused,
    keys: unused,
    idle: unused,
    activity: async () => ok({ result: "ok", session_id: ID, ...state.activity }),
    stopUnit: unused,
    stop: async () => {
      calls.push("stop");
      return ok({ result: "stopped", session_id: ID, name: "n" });
    },
    status: async () => state.status,
    usage: async () => ok({ result: "ok", session_id: ID, usage: null }),
    buckets: async () => ok({ result: "ok", session_id: ID, buckets: null }),
    login: async () => ok({ logged_in: true }),
    resume: async (_alias, _id, firstMessage) => {
      prompts.push(firstMessage);
      calls.push("resume");
      seen.push(`resume:${intents()}`);
      await state.onResume();
      return state.resume;
    },
  };
  const local = new FakeSessionRunner(noDevd);
  const ensureCalls: string[] = [];
  const slotTakes: string[] = [];
  const realEnsure = (alias: string) => ensureRunning({ alias, provider, transport, store, clock });
  const add = (
    id: string,
    name: string,
    card: string,
    status: "gone" | "running" = "gone",
    machine = "w1",
    role: "engineer" | "tl" = "engineer",
    cwd = "/remote/wt",
  ) => {
    insertOpen(store, {
      session_id: id,
      name,
      role,
      card_id: role === "tl" ? null : card,
      project: "p1",
      machine,
      runtime: "claude",
      handle: "h",
      cwd,
      status: "running",
      started_at: clock.now(),
    });
    if (status === "gone") store.recordSessionExit(id, null);
  };
  const lockDir = join(tempDir(), "locks");
  const noEnsure = (): LifecycleDeps => {
    const { ensure: _e, ...rest } = deps();
    return rest;
  };
  const deps = (over: Partial<LifecycleDeps> = {}): LifecycleDeps => ({
    store,
    runner: local,
    runnerFor: (m) => runnerFor(m, worker, local),
    machines: {
      hq: { slots: 4 },
      w1: {
        slots: opts.slots ?? 2,
        ssh: SSH,
        ...(opts.withProvider === false ? {} : { provider: GCE }),
      },
    },
    clock,
    lockDir,
    rolesDir: tempDir(),
    slots: {
      take: async () => {
        slotTakes.push("take");
        return err({ kind: "full", detail: "unused" });
      },
      releaseNamed: () => {},
      serverPid: async () => null,
    },
    ensure: (alias) => {
      ensureCalls.push(alias);
      return realEnsure(alias);
    },
    report: (l) => reports.push(l),
    ...over,
  });
  /** Closes the database and opens the same file again, as the next CLI invocation does. */
  const reopen = () => {
    store.close();
    const again = Store.open(dbPath, clock);
    if (!again.ok) throw new Error("store");
    store = again.value;
    watch(store);
  };
  const power = (state: "running" | "stopped" | "stopping", changed_at = clock.now()) =>
    store.setMachinePower({ machine: "w1", state, changed_at, idle_polls: 0 });
  return {
    slotTakes,
    noEnsure,
    clock,
    get store() {
      return store;
    },
    reopen,
    answer,
    seen,
    prompts,
    calls,
    reports,
    state,
    provider,
    add,
    deps,
    power,
    ensureCalls,
    lockDir,
    dbPath,
    transport,
  };
}

type Rig = ReturnType<typeof rig>;
/** Drive recovery through the public tick while replacing VM side effects. */
async function tick(t: Rig, life = t.deps()): Promise<string[]> {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "test",
      db_path: t.dbPath,
      projects: {},
    }),
  );
  const errors: string[] = [];
  const base = realCliDeps(fetch, { runner: () => t.deps().runner }, t.clock);
  const code = await main(["tick"], {
    ...base,
    env: { HOME: home },
    out: () => {},
    err: (s) => errors.push(s),
    tick: {
      ctx: (ctx) => Object.assign(ctx.life, life),
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    },
  });
  expect(code).toBe(0);
  return errors.filter((s) => s.includes("devd tick: warning:"));
}
const message = (t: Rig, to = "eng:MOX-9") =>
  t.store.addMessage({ kind: "owner-line", type: "message", from: "owner", to, text: "hello" });
const fail = (t: Rig) => {
  t.state.startResult = err({ kind: "failed", exitCode: 1, detail: "quota exceeded" });
};
const events = (t: Rig) => t.store.eventsOfKind("machine.start-failed").map((e) => e.data);
const untouched = (t: Rig, id = ID) => {
  const row = t.store.getSession(id);
  expect(row?.status).toBe("gone");
  expect(row?.auto_resumes).toBe(0);
  expect(row?.resumed_at ?? null).toBeNull();
  expect(t.store.lastAutoResumeAt(id)).toBeNull();
  expect(t.store.lastWakeAt(id)).toBeNull();
  expect(t.store.activeSpawnIntents("w1")).toEqual([]);
};
const held = (seen: readonly string[], kind: string) =>
  seen.filter((e) => e.startsWith(`${kind}:`));

describe("automatic resume starts a stopped machine", () => {
  test("start, a failed probe, an answered probe, then the runner, under an intent", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopped");
    message(t);
    expect(await recoverFor("eng:MOX-9", t.deps(), {})).toEqual([]);
    expect(t.calls).toEqual(["start", "probe", "probe", "resume"]);
    expect(t.seen).toEqual(["start:1", "probe:1", "probe:1", "resume:1", "mark:1"]);
    const row = t.store.getSession(ID);
    expect(row?.status).toBe("running");
    expect(row?.auto_resumes).toBe(1);
    expect(t.store.autoResumesOf(ID, "message")).toBe(1);
    expect(t.store.activeSpawnIntents("w1")).toEqual([]);
    expect(t.reports).toEqual([]);
  });

  test("a crash resume of a gone TL starts the machine once and resumes", async () => {
    const t = rig();
    t.add(ID, "tl:p1", "", "gone", "w1", "tl");
    t.power("stopped");
    expect(await tick(t)).toEqual([]);
    expect(t.calls.filter((c) => c === "start")).toHaveLength(1);
    expect(t.calls.at(-1)).toBe("resume");
    expect(t.store.autoResumesOf(ID, "crash")).toBe(1);
    expect(t.store.getSession(ID)?.status).toBe("running");
    expect(t.store.activeSpawnIntents("w1")).toEqual([]);
  });

  test("a stalled live session on a running machine is woken without ensure", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9", "running");
    t.power("running");
    message(t);
    t.clock.advance(10 * MIN);
    t.state.activity = { quiet_s: 600, tool_running: false };
    t.store.appendEvent("machine.start-failed", { machine: "w1", session: OTHER, error: "x" });
    expect(await recoverFor("eng:MOX-9", t.deps(), {})).toEqual([]);
    expect(t.ensureCalls).toEqual([]);
    expect(t.calls).toEqual(["stop", "resume"]);
    expect(t.store.getSession(ID)?.status).toBe("running");
    expect(t.store.lastWakeAt(ID)).not.toBeNull();
  });
});

describe("a failed start", () => {
  test("warns once, writes one event and leaves everything", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopped");
    const id = message(t);
    fail(t);
    const w = await recoverFor("eng:MOX-9", t.deps(), {});
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("could not be started:");
    expect(w[0]).toContain("quota exceeded");
    expect(t.calls).toEqual(["start"]);
    expect(t.seen).toEqual(["start:1"]);
    untouched(t);
    expect(events(t)).toEqual([{ machine: "w1", session: ID, error: expect.any(String) }]);
    expect(events(t)[0]?.error).toContain("quota exceeded");
    expect(t.store.pendingMessages(["eng:MOX-9", ID]).map((m) => m.id)).toEqual([id]);
    expect(t.reports).toEqual([]);
  });

  test("a runner resume that fails after the start leaves the counters and no intent", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopped");
    message(t);
    t.state.resume = ok({ result: "failed", reason: "no worktree" });
    const w = await recoverFor("eng:MOX-9", t.deps(), {});
    expect(w.join("\n")).toContain("could not be resumed");
    expect(held(t.seen, "resume")).toEqual(["resume:1"]);
    untouched(t);
    expect(events(t)).toEqual([]);
  });

  test("six later polls leave the machine alone and the retry comes after 10 minutes", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.add(OTHER, "eng:MOX-8", "MOX-8");
    t.power("stopped");
    const m9 = message(t);
    const m8 = message(t, "eng:MOX-8");
    fail(t);
    await recoverFor("eng:MOX-9", t.deps(), {});
    t.reopen();
    const calls = t.calls.length;
    for (let i = 0; i < 6; i++) {
      t.clock.advance(MIN);
      t.reopen();
      expect(await recoverFor("eng:MOX-8", t.deps(), {})).toEqual([]);
      expect(await recoverFor("eng:MOX-9", t.deps(), {})).toEqual([]);
    }
    expect(t.calls.length).toBe(calls);
    expect(t.ensureCalls).toHaveLength(1);
    expect(events(t)).toHaveLength(1);
    expect(t.store.pendingMessages(["eng:MOX-9", ID]).map((m) => m.id)).toEqual([m9]);
    expect(t.store.pendingMessages(["eng:MOX-8", OTHER]).map((m) => m.id)).toEqual([m8]);
    t.clock.advance(4 * MIN);
    t.reopen();
    t.state.startResult = ok(undefined);
    expect(await recoverFor("eng:MOX-9", t.deps(), {})).toEqual([]);
    expect(t.calls.slice(calls)).toEqual(["start", "probe", "probe", "resume"]);
    // The resume text hands over the message for the Engineer to acknowledge.
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]).toContain("hello");
    expect(t.prompts[0]).toContain(String(m9));
    expect(t.store.pendingMessages(["eng:MOX-9", ID]).map((m) => m.id)).toEqual([m9]);
    expect(t.store.getSession(ID)?.status).toBe("running");
  });

  test("a second gone session on the same machine is skipped in one recovery pass", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.add(OTHER, "eng:MOX-8", "MOX-8");
    t.power("stopped");
    message(t);
    message(t, "eng:MOX-8");
    fail(t);
    const warnings = await tick(t);
    expect(warnings.filter((w) => w.includes("could not be started"))).toHaveLength(1);
    expect(t.ensureCalls).toHaveLength(1);
    expect(t.calls).toEqual(["start"]);
    expect(events(t)).toHaveLength(1);
  });

  test("a failed start of another machine does not hold this one back", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopped");
    message(t);
    t.store.appendEvent("machine.start-failed", { machine: "w2", session: OTHER, error: "x" });
    await recoverFor("eng:MOX-9", t.deps(), {});
    expect(t.calls).toEqual(["start", "probe", "probe", "resume"]);
    expect(t.store.getSession(ID)?.status).toBe("running");
  });

  test("a probe that never answers fails the same way and keeps the record running", async () => {
    const t = rig({ answers: [ran(1)] });
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopped");
    const m9 = message(t);
    const w = await recoverFor("eng:MOX-9", t.deps(), {});
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("did not answer within 180 s");
    expect(t.store.getMachinePower("w1")?.state).toBe("running");
    expect(held(t.seen, "probe").length).toBeGreaterThan(0);
    expect(held(t.seen, "probe").every((e) => e === "probe:1")).toBe(true);
    expect(t.calls).not.toContain("resume");
    untouched(t);
    expect(events(t)).toHaveLength(1);
    // Inside 10 minutes nothing is called.
    t.reopen();
    t.clock.advance(9 * MIN);
    const before = t.ensureCalls.length;
    expect(await recoverFor("eng:MOX-9", t.deps(), {})).toEqual([]);
    expect(t.ensureCalls.length).toBe(before);
    expect(t.store.pendingMessages(["eng:MOX-9", ID]).map((m) => m.id)).toEqual([m9]);
    // After 10 minutes ensure is called again, fails again, and writes a new event.
    t.reopen();
    t.clock.advance(2 * MIN);
    const again = await recoverFor("eng:MOX-9", t.deps(), {});
    expect(again).toHaveLength(1);
    expect(t.ensureCalls.length).toBe(before + 1);
    expect(events(t)).toHaveLength(2);
    expect(t.calls).not.toContain("resume");
    // A later poll with an answering probe resumes the session.
    t.reopen();
    t.clock.advance(11 * MIN);
    t.answer([ran(0)]);
    expect(await recoverFor("eng:MOX-9", t.deps(), {})).toEqual([]);
    expect(t.calls.at(-1)).toBe("resume");
    expect(t.store.getSession(ID)?.status).toBe("running");
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]).toContain(String(m9));
    expect(t.store.pendingMessages(["eng:MOX-9", ID]).map((m) => m.id)).toEqual([m9]);
  });

  test("a machine being stopped is not started, whatever the failure memory says", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9");
    t.power("stopping");
    message(t);
    t.store.appendEvent("machine.start-failed", { machine: "w1", session: ID, error: "x" });
    const w = await recoverFor("eng:MOX-9", t.deps(), {});
    expect(w.join("\n")).toContain("is being stopped");
    expect(t.calls).toEqual([]);
    expect(t.ensureCalls).toEqual([]);
    expect(events(t)).toHaveLength(1);
  });
});

describe("no start", () => {
  test("a machine without a provider, or deps without ensure, call no ensure", async () => {
    const t = rig({ withProvider: false });
    t.add(ID, "eng:MOX-9", "MOX-9");
    message(t);
    await recoverFor("eng:MOX-9", t.deps(), {});
    expect(t.ensureCalls).toEqual([]);
    const u = rig();
    u.add(ID, "eng:MOX-9", "MOX-9");
    message(u);
    await recoverFor("eng:MOX-9", u.noEnsure(), {});
    expect(u.calls).toEqual(["resume"]);
  });

  test("a session on hq calls no ensure", async () => {
    const t = rig();
    t.add(ID, "eng:MOX-9", "MOX-9", "gone", "hq", "engineer", tempDir());
    message(t);
    const slots = {
      take: async () => ok({ file: "slot", setPid: async () => ok(undefined), release: () => {} }),
      releaseNamed: () => {},
      serverPid: async () => 1234,
    };
    const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
    const w = await recoverFor("eng:MOX-9", t.deps({ slots, runner }), {});
    expect(w).toEqual([]);
    expect(t.ensureCalls).toEqual([]);
    expect(t.store.getSession(ID)?.status).toBe("running");
    expect(t.store.autoResumesOf(ID, "message")).toBe(1);
  });
});
