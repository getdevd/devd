import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type WorkerClient, workerClient } from "../../../src/remote/worker.ts";
import {
  describeLifecycleError,
  type LifecycleDeps,
  refreshSessions,
  resumeSession,
  stopSession,
} from "../../../src/sessions/lifecycle.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { type DevdExec, FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { badReply, noAnswer, notRun } from "../../helpers/fake-worker.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The run-time limit that an Engineer once had: 4 hours. */
const ENGINEER_WALL_TIME_MS = 4 * 60 * 60 * 1000;

const ID = "00000000-0000-4000-8000-0000000000a1";
const HQ_ID = "00000000-0000-4000-8000-0000000000b1";
const noDevd: DevdExec = async () => {
  throw new Error("these tests never run devd in a session");
};
const SSH = { host: "vm-1", user: "dev", key: "/k" };

type Of<V extends "status" | "usage" | "buckets" | "idle" | "activity" | "stop" | "resume"> =
  Awaited<ReturnType<WorkerClient[V]>>;
type Answers = {
  status?: Of<"status">;
  usage?: Of<"usage">;
  buckets?: Of<"buckets">;
  idle?: Of<"idle">;
  activity?: Of<"activity">;
  stop?: Of<"stop">;
  resume?: Of<"resume">;
};
const unknownReply: Of<"status"> = ok({ result: "unknown", session_id: ID });
const failed = (reason: string): Of<"status"> => ok({ result: "failed", reason });
const running: Of<"status"> = ok({
  result: "running",
  session_id: ID,
  name: "n",
  handle: "h",
  cwd: "/",
});
const stoppedStatus: Of<"status"> = ok({
  result: "stopped",
  session_id: ID,
  name: "n",
  handle: "h",
  cwd: "/",
});
const stopReply = (result: "stopped" | "already-gone"): Of<"stop"> =>
  ok({ result, session_id: ID, name: "n" });
const resumeReply = (result: "resumed" | "already-running"): Of<"resume"> =>
  ok({ result, session_id: ID, name: "n", secret_hash: "a".repeat(64) });
const resumed = resumeReply("resumed");

/** A worker client that answers each verb from `answers` and records the calls. */
function client(answers: Answers) {
  const calls: string[] = [];
  const worker: WorkerClient = {
    start: async () => {
      throw new Error("no start");
    },
    // The worker's list is the record of its units: an ended unit is absent from it.
    live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 }),
    status: async (alias, id) => {
      calls.push(`status ${alias} ${id}`);
      return answers.status ?? unknownReply;
    },
    usage: async (alias, id) => {
      calls.push(`usage ${alias} ${id}`);
      return answers.usage ?? ok({ result: "ok", session_id: ID, usage: null });
    },
    buckets: async (alias, id) => {
      calls.push(`buckets ${alias} ${id}`);
      return answers.buckets ?? ok({ result: "ok", session_id: ID, buckets: null });
    },
    pane: async () => {
      throw new Error("no pane");
    },
    keys: async () => {
      throw new Error("no keys");
    },
    idle: async (alias, id) => {
      calls.push(`idle ${alias} ${id}`);
      return answers.idle ?? ok({ result: "ok", session_id: ID, idle_s: null });
    },
    activity: async (alias, id) => {
      calls.push(`activity ${alias} ${id}`);
      return (
        answers.activity ?? ok({ result: "ok", session_id: ID, quiet_s: 0, tool_running: false })
      );
    },
    stopUnit: async () => {
      throw new Error("stopUnit is not used here");
    },
    stop: async (alias, id) => {
      calls.push(`stop ${alias} ${id}`);
      return answers.stop ?? ok({ result: "unknown", session_id: ID });
    },
    login: async () => ok({ logged_in: true }),
    resume: async (alias, id, message) => {
      calls.push(`resume ${alias} ${id} ${message}`);
      return answers.resume ?? ok({ result: "unknown", session_id: ID });
    },
  };
  return { worker, calls };
}

// Loaded inside each test. Without the module, remote rows fall to the local runner and the
// tests fail by assertion, so a run before the change still writes a report.
type RunnerFor = typeof import("../../../src/sessions/remote-runner.ts").runnerFor;
const loadRunnerFor = async (): Promise<RunnerFor> => {
  try {
    return (await import("../../../src/sessions/remote-runner.ts")).runnerFor;
  } catch {
    return (_machine, _client, local) => local;
  }
};

async function setup(slots = 2) {
  const runnerFor = await loadRunnerFor();
  const clock = new SupervisedClock(1_000_000);
  const s = Store.open(join(tempDir(), "devd.db"), clock);
  if (!s.ok) throw new Error(s.error.kind);
  const store = s.value;
  const local = new FakeSessionRunner(noDevd);
  const add = (id: string, name: string, machine: string, cwd: string, card = "MOX-9") =>
    store.insertSession({
      session_id: id,
      name,
      role: "engineer",
      card_id: card,
      project: "p1",
      machine,
      runtime: "claude",
      handle: "h",
      cwd,
      status: "running",
      started_at: clock.now(),
    });
  const deps = (c: ReturnType<typeof client>): LifecycleDeps => ({
    store,
    runner: local,
    runnerFor: (m) => runnerFor(m, c.worker, local),
    machines: { hq: { slots: 4 }, a: { slots, ssh: SSH } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  });
  return { clock, store, add, deps, local };
}

describe("refresh of a remote row", () => {
  test("stopped becomes gone with no reason; running stays", async () => {
    const t = await setup();
    t.add(ID, "eng:MOX-9", "a", "/remote/wt");
    const run = client({ status: running });
    await refreshSessions(t.deps(run));
    expect(t.store.getSession(ID)?.status).toBe("running");
    expect(run.calls.map((c) => c.split(" ")[0])).toEqual(["status", "usage", "buckets"]);
    const stopped = client({ status: stoppedStatus });
    await refreshSessions(t.deps(stopped));
    const row = t.store.getSession(ID);
    expect(row?.status).toBe("gone");
    expect(row?.exit_reason).toBeNull();
    // The final usage was read at the exit.
    expect(row?.final_usage_at).not.toBeNull();
    // A gone row whose final usage is read is not read again.
    t.store.markSessionResumed(ID);
    t.store.recordSessionExit(ID, "stop");
    t.store.markFinalUsage(ID);
    const after = client({});
    await refreshSessions(t.deps(after));
    expect(after.calls).toEqual([]);
  });

  test.each([
    ["unknown", unknownReply],
    ["failed", failed("boom")],
    ["no-answer", noAnswer()],
    ["not-run", notRun()],
    ["bad-reply", badReply()],
  ] satisfies [string, Of<"status">][])(
    "%s leaves the row running with a warning, and hq rows still refresh",
    async (_n, a) => {
      const t = await setup();
      t.add(ID, "eng:MOX-9", "a", "/remote/wt");
      t.add(HQ_ID, "eng:MOX-8", "hq", "/hq/wt");
      const res = await refreshSessions(t.deps(client({ status: a })));
      expect(res.ok && res.value.warnings.filter((w) => w.includes("machine a"))).toHaveLength(1);
      expect(t.store.getSession(ID)?.status).toBe("running");
      // The hq row was checked too: its local runner has no such session.
      expect(res.ok && res.value.warnings.filter((w) => w.startsWith("eng:MOX-8: "))).toHaveLength(
        1,
      );
    },
  );

  test("a failed refresh leaves an idle row with a pending message alone", async () => {
    const t = await setup();
    t.add(ID, "eng:MOX-9", "a", "/remote/wt");
    t.store.setIdleSince(ID, t.clock.now());
    t.store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "eng:MOX-9",
      text: "hi",
    });
    const c = client({ status: noAnswer() });
    const res = await refreshSessions(t.deps(c));
    expect(c.calls).toEqual([`status a ${ID}`]);
    expect(res.ok && res.value.warnings).toHaveLength(1);
    expect(t.store.getSession(ID)?.status).toBe("running");
  });

  test("48 hours on, a remote Engineer still runs and gets no stop call", async () => {
    const t = await setup();
    t.add(ID, "eng:MOX-9", "a", "/remote/wt");
    t.clock.advance(12 * ENGINEER_WALL_TIME_MS);
    const c = client({ status: running, stop: stopReply("stopped") });
    await refreshSessions(t.deps(c));
    expect(c.calls.filter((x) => x.startsWith("stop"))).toEqual([]);
    expect(t.store.getSession(ID)?.status).toBe("running");
  });
});

describe("stop and resume of a remote row", () => {
  test("stop records stop, or ended by itself; an error changes nothing", async () => {
    const t = await setup();
    t.add(ID, "eng:MOX-9", "a", "/remote/wt");
    const bad = await stopSession(ID, t.deps(client({ status: running, stop: noAnswer() })));
    expect(bad.ok).toBe(false);
    expect(t.store.getSession(ID)?.status).toBe("running");
    const done = await stopSession(
      ID,
      t.deps(client({ status: running, stop: stopReply("stopped") })),
    );
    expect(done.ok).toBe(true);
    expect(t.store.getSession(ID)?.exit_reason).toBe("stop");
    const t2 = await setup();
    t2.add(ID, "eng:MOX-9", "a", "/remote/wt");
    const gone = await stopSession(
      ID,
      t2.deps(client({ status: running, stop: stopReply("already-gone") })),
    );
    expect(gone.ok && gone.value.alreadyGone).toBe(true);
    expect(t2.store.getSession(ID)?.exit_reason).toBeNull();
  });

  test("resume calls the worker once, skips the local directory check", async () => {
    const t = await setup();
    t.add(ID, "eng:MOX-9", "a", "/not/on/hq");
    t.store.recordSessionExit(ID, null);
    const c = client({ resume: resumed });
    const res = await resumeSession({ session: ID, message: "go", env: {} }, t.deps(c));
    expect(res.ok).toBe(true);
    expect(c.calls).toEqual([`resume a ${ID} go`]);
    const row = t.store.getSession(ID);
    expect(row?.status).toBe("running");
    expect(row?.resumed_at).not.toBeNull();
  });

  test("a worker that already runs the session under a secret HQ does not hold is taken as resumed", async () => {
    const t = await setup();
    t.add(ID, "eng:MOX-9", "a", "/x");
    t.store.setSessionSecretHash(ID, "b".repeat(64));
    t.store.recordSessionExit(ID, null);
    const c = client({ resume: resumeReply("already-running") });
    const res = await resumeSession({ session: ID, message: "go", env: {} }, t.deps(c));
    expect(res.ok).toBe(true);
    expect(t.store.getSession(ID)?.status).toBe("running");
    expect(t.store.sessionSecretHash(ID)).toBe("a".repeat(64));
  });

  test("a resume whose first reply ssh lost ends with the worker's new secret on HQ", async () => {
    const t = await setup();
    t.add(ID, "eng:MOX-9", "a", "/x");
    t.store.setSessionSecretHash(ID, "b".repeat(64));
    t.store.recordSessionExit(ID, null);
    const again = {
      result: "already-running",
      session_id: ID,
      name: "eng:MOX-9",
      secret_hash: "c".repeat(64),
    };
    // The first call did the resume on the worker, then ssh lost the reply.
    const transport = sequencedTransport([ran(255), ran(0, `${JSON.stringify(again)}\n`)]);
    const c = { worker: workerClient(transport), calls: [] };
    const res = await resumeSession({ session: ID, message: "go", env: {} }, t.deps(c));
    expect(res.ok).toBe(true);
    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[1]).toEqual(transport.calls[0]);
    expect(t.store.getSession(ID)?.status).toBe("running");
    expect(t.store.sessionSecretHash(ID)).toBe("c".repeat(64));
  });

  test("a worker that already runs the session under the secret HQ holds restores the row", async () => {
    const t = await setup();
    t.add(ID, "eng:MOX-9", "a", "/x");
    t.store.setSessionSecretHash(ID, "a".repeat(64));
    t.store.recordSessionExit(ID, null);
    const c = client({ resume: resumeReply("already-running") });
    const res = await resumeSession({ session: ID, message: "go", env: {} }, t.deps(c));
    expect(res.ok).toBe(true);
    expect(t.store.getSession(ID)?.status).toBe("running");
    expect(t.store.eventsOfKind("session.resume").at(-1)?.data.by).toBe("live-list");
    expect(t.store.sessionSecretHash(ID)).toBe("a".repeat(64));
  });

  test("a failed reply leaves the row gone", async () => {
    const t = await setup();
    t.add(ID, "eng:MOX-9", "a", "/x");
    t.store.recordSessionExit(ID, null);
    const res = await resumeSession(
      { session: ID, message: "go", env: {} },
      t.deps(client({ resume: ok({ result: "failed", reason: "no worktree" }) })),
    );
    expect(res.ok).toBe(false);
    expect(t.store.getSession(ID)?.status).toBe("gone");
  });

  test("a full machine refuses and makes no call", async () => {
    const t = await setup(1);
    t.add(ID, "eng:MOX-9", "a", "/x");
    t.store.recordSessionExit(ID, null);
    t.add("00000000-0000-4000-8000-0000000000a2", "eng:MOX-10", "a", "/y", "MOX-10");
    const c = client({ resume: resumed });
    const res = await resumeSession({ session: ID, message: "go", env: {} }, t.deps(c));
    expect(!res.ok && describeLifecycleError(res.error)).toContain("no machine has a free slot");
    expect(c.calls).toEqual([]);
  });
});

describe("resume and the slots of a machine", () => {
  const OTHER = "00000000-0000-4000-8000-0000000000a2";

  test("a machine whose only other session is gone has a free slot", async () => {
    const t = await setup(1);
    t.add(ID, "eng:MOX-9", "a", "/x");
    t.store.recordSessionExit(ID, null);
    t.add(OTHER, "eng:MOX-10", "a", "/y", "MOX-10");
    t.store.recordSessionExit(OTHER, null);
    const c = client({ resume: resumed });
    const res = await resumeSession({ session: ID, message: "go", env: {} }, t.deps(c));
    expect(res.ok).toBe(true);
    expect(c.calls).toEqual([`resume a ${ID} go`]);
  });

  test("a running session fills a one-slot machine and the refusal names it", async () => {
    const t = await setup(1);
    t.add(ID, "eng:MOX-9", "a", "/x");
    t.store.recordSessionExit(ID, null);
    t.add(OTHER, "eng:MOX-10", "a", "/y", "MOX-10");
    const c = client({ resume: resumed });
    const res = await resumeSession({ session: ID, message: "go", env: {} }, t.deps(c));
    expect(!res.ok && describeLifecycleError(res.error)).toContain("a: full (eng:MOX-10)");
    expect(c.calls).toEqual([]);
  });
});

describe("the remote runner", () => {
  test("usage and idle read the worker's answer; null is a value", async () => {
    const runnerFor = await loadRunnerFor();
    const ref = { sessionId: ID, name: "n", runtime: "claude", handle: "h" };
    const tokens = {
      input_tokens: 1,
      cache_read_tokens: 2,
      cache_creation_tokens: 3,
      output_tokens: 4,
    };
    const c = client({
      usage: ok({ result: "ok", session_id: ID, usage: tokens }),
      idle: ok({ result: "ok", session_id: ID, idle_s: 90 }),
    });
    const r = runnerFor("a", c.worker, new FakeSessionRunner(noDevd));
    expect(await r.usage(ref)).toEqual(ok(tokens));
    expect(await r.idle(ref)).toEqual(ok(90));
    expect(c.calls).toEqual([`usage a ${ID}`, `idle a ${ID}`]);
    const none = runnerFor("a", client({}).worker, new FakeSessionRunner(noDevd));
    expect(await none.usage(ref)).toEqual(ok(null));
    expect(await none.idle(ref)).toEqual(ok(null));
  });

  test("activity reads the worker's quiet seconds and tool reading; null is a value", async () => {
    const runnerFor = await loadRunnerFor();
    const ref = { sessionId: ID, name: "n", runtime: "claude", handle: "h" };
    const c = client({
      activity: ok({ result: "ok", session_id: ID, quiet_s: 301, tool_running: true }),
    });
    const r = runnerFor("a", c.worker, new FakeSessionRunner(noDevd));
    expect(await r.activity(ref)).toEqual(ok({ quiet_s: 301, tool_running: true }));
    expect(c.calls).toEqual([`activity a ${ID}`]);
    const unknownTool = client({
      activity: ok({ result: "ok", session_id: ID, quiet_s: 5, tool_running: null }),
    });
    const n = runnerFor("a", unknownTool.worker, new FakeSessionRunner(noDevd));
    expect(await n.activity(ref)).toEqual(ok({ quiet_s: 5, tool_running: null }));
  });

  test("activity is an error naming the machine for any answer but ok", async () => {
    const runnerFor = await loadRunnerFor();
    const ref = { sessionId: ID, name: "n", runtime: "claude", handle: "h" };
    const bad: Of<"activity">[] = [
      ok({ result: "unknown", session_id: ID }),
      ok({ result: "failed", reason: "boom" }),
      err({ kind: "bad-reply", detail: "the reply is empty" }),
      err({ kind: "no-answer", detail: "no answer within 30000 ms" }),
    ];
    for (const answer of bad) {
      const r = runnerFor("a", client({ activity: answer }).worker, new FakeSessionRunner(noDevd));
      const p = await r.activity(ref);
      expect(!p.ok && p.error.kind).toBe("idle-failed");
      expect(!p.ok && p.error.detail).toContain("machine a: ");
    }
  });

  test("usage and idle are errors naming the machine for any answer but ok", async () => {
    const runnerFor = await loadRunnerFor();
    const ref = { sessionId: ID, name: "n", runtime: "claude", handle: "h" };
    const bad: [string, Of<"usage"> & Of<"idle">][] = [
      ["unknown", ok({ result: "unknown", session_id: ID })],
      ["failed", ok({ result: "failed", reason: "boom" })],
      ["bad-reply", err({ kind: "bad-reply", detail: "the reply is empty" })],
      ["no-answer", err({ kind: "no-answer", detail: "no answer within 30000 ms" })],
    ];
    for (const [, answer] of bad) {
      const r = runnerFor(
        "a",
        client({ usage: answer, idle: answer }).worker,
        new FakeSessionRunner(noDevd),
      );
      const u = await r.usage(ref);
      expect(!u.ok && u.error.kind).toBe("usage-failed");
      expect(!u.ok && u.error.detail).toContain("machine a: ");
      const i = await r.idle(ref);
      expect(!i.ok && i.error.kind).toBe("idle-failed");
      expect(!i.ok && i.error.detail).toContain("machine a: ");
    }
  });

  test("only a usage error the worker answered is marked answered", async () => {
    const runnerFor = await loadRunnerFor();
    const ref = { sessionId: ID, name: "n", runtime: "claude", handle: "h" };
    const cases: [Of<"usage"> & Of<"buckets">, true | undefined][] = [
      [ok({ result: "unknown", session_id: ID }), true],
      [ok({ result: "failed", reason: "boom" }), true],
      [err({ kind: "bad-reply", detail: "the reply is empty" }), undefined],
      [err({ kind: "no-answer", detail: "no answer within 30000 ms" }), undefined],
    ];
    for (const [answer, answered] of cases) {
      const r = runnerFor(
        "a",
        client({ usage: answer, buckets: answer }).worker,
        new FakeSessionRunner(noDevd),
      );
      for (const read of [await r.usage(ref), await r.buckets(ref)]) {
        expect(!read.ok && read.error.kind).toBe("usage-failed");
        const error = read.ok ? null : read.error;
        expect(error?.detail).toContain("machine a: ");
        expect(error?.kind === "usage-failed" ? error.answered : "none").toBe(answered);
      }
    }
  });

  /** Two gone rows on machine `a`; the worker gives `first` for the older row's usage. */
  async function twoGone(first: Of<"usage">, firstBuckets?: Of<"buckets">) {
    const t = await setup();
    t.add(ID, "eng:MOX-9", "a", "/remote/wt");
    t.clock.advance(1);
    t.add(HQ_ID, "eng:MOX-8", "a", "/remote/wt2", "MOX-8");
    t.store.recordSessionExit(ID, "stop");
    t.store.recordSessionExit(HQ_ID, "stop");
    const c = client({});
    const usage = c.worker.usage;
    c.worker.usage = async (alias, id, ms) => (id === ID ? first : usage(alias, id, ms));
    const buckets = c.worker.buckets;
    c.worker.buckets = async (alias, id, ms) =>
      id === ID && firstBuckets !== undefined ? firstBuckets : buckets(alias, id, ms);
    const res = await refreshSessions(t.deps(c));
    return { t, c, warnings: res.ok ? res.value.warnings : null };
  }

  test("a gone row the worker does not know keeps its retry after an hour and a later row is still read", async () => {
    const { t, c, warnings } = await twoGone(ok({ result: "unknown", session_id: ID }));
    expect(warnings).toEqual([
      "a/eng:MOX-9: could not read the session's usage: machine a: the worker said unknown",
    ]);
    expect(t.store.getSession(ID)?.final_usage_at).toBeNull();
    expect(t.store.getSession(HQ_ID)?.final_usage_at).not.toBeNull();
    expect(c.calls).toContain(`usage a ${HQ_ID}`);
    // The answer had no usage: the row is not read again for an hour, then it is read again.
    const soon = client({});
    await refreshSessions(t.deps(soon));
    expect(soon.calls.filter((x) => x.startsWith("usage "))).toEqual([]);
    t.clock.advance(60 * 60 * 1000);
    const again = client({});
    await refreshSessions(t.deps(again));
    expect(again.calls.filter((x) => x.startsWith("usage "))).toEqual([`usage a ${ID}`]);
  });

  test("an answered usage error and then no answer for buckets stops the machine", async () => {
    const { t, c } = await twoGone(
      ok({ result: "unknown", session_id: ID }),
      err({ kind: "no-answer", detail: "no answer within 5000 ms" }),
    );
    expect(t.store.getSession(HQ_ID)?.final_usage_at).toBeNull();
    expect(c.calls).not.toContain(`usage a ${HQ_ID}`);
  });

  test("a gone row whose read gets no answer stops the later reads of its machine", async () => {
    const { t, c } = await twoGone(err({ kind: "no-answer", detail: "no answer within 5000 ms" }));
    expect(t.store.getSession(ID)?.final_usage_at).toBeNull();
    expect(t.store.getSession(HQ_ID)?.final_usage_at).toBeNull();
    expect(c.calls).not.toContain(`usage a ${HQ_ID}`);
  });

  test("start is refused", async () => {
    const c = client({});
    const runnerFor = await loadRunnerFor();
    const r = runnerFor("a", c.worker, new FakeSessionRunner(noDevd));
    const settle = async <T>(p: Promise<T>) => p.catch(() => "threw");
    const s = await settle(r.detach([]));
    expect(s).toEqual(
      err({ kind: "detach-failed", detail: "machine a: detach is not supported on a machine" }),
    );
    const spec: SessionSpec = {
      target: { role: "engineer", card: LinearId.parse("MOX-9") },
      cwd: "/x",
      rolePromptFile: "/p",
      firstMessage: "go",
      env: {},
      tools: { mcpServers: {}, allowedTools: [] },
    };
    expect(await settle(r.start(spec))).toEqual(
      err({ kind: "start-failed", detail: "machine a: start is not supported on a machine" }),
    );
  });
});

describe("refresh of a gone remote row that still runs", () => {
  test("a done row whose worker unit runs is stopped through the worker once", async () => {
    const t = await setup();
    t.store.setMachinePower({ machine: "a", state: "running", changed_at: 1, idle_polls: 0 });
    t.add(ID, "eng:MOX-9", "a", "/remote/wt");
    t.clock.advance(1000);
    t.store.appendEvent("card.done", { card: "MOX-9", session: ID });
    t.store.recordSessionExit(ID, "done");
    t.store.markFinalUsage(ID);
    const run = client({ status: running, stop: stopReply("stopped") });
    const res = await refreshSessions(t.deps(run));
    expect(res.ok && res.value.warnings.join("\n")).toContain(
      "was recorded gone but still ran on a; stopped it",
    );
    expect(run.calls.filter((c) => c.startsWith("stop"))).toEqual([`stop a ${ID}`]);
    expect(t.store.eventsOfKind("session.orphan-stopped")).toHaveLength(1);
    const after = client({ status: stoppedStatus });
    await refreshSessions(t.deps(after));
    expect(after.calls).toEqual([`status a ${ID}`]);
  });

  test("a blocked row whose worker unit runs is flagged once and never stopped", async () => {
    const t = await setup();
    t.store.setMachinePower({ machine: "a", state: "running", changed_at: 1, idle_polls: 0 });
    t.add(ID, "eng:MOX-9", "a", "/remote/wt");
    t.store.appendEvent("card.blocked", { card: "MOX-9", session: ID, reason: "x" });
    t.store.recordSessionExit(ID, "blocked");
    t.store.markFinalUsage(ID);
    const run = client({ status: running, stop: stopReply("stopped") });
    await refreshSessions(t.deps(run));
    await refreshSessions(t.deps(run));
    expect(run.calls.some((c) => c.startsWith("stop"))).toBe(false);
    expect(t.store.eventsOfKind("session.gone-but-running")).toHaveLength(1);
  });
});
