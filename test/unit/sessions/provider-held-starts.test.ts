/** While a provider is held, no start, resume or restart of a session on it calls its runner. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { passSteps } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { appendHold, type HeldTool } from "../../../src/core/provider-hold.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type ExitReason, type NewSession, Store } from "../../../src/core/store.ts";
import {
  type LifecycleDeps,
  prepareResume,
  recoverSessionsLocked,
  resumeSession,
} from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionTarget } from "../../../src/sessions/runner.ts";
import { type SpawnDeps, type SpawnRequest, spawnSession } from "../../../src/sessions/spawn.ts";
import { TickCallError, TickCalls } from "../../../src/tick/calls.ts";
import { stopContextLimit } from "../../../src/tick/context-limit.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { retroDepsOf } from "../../../src/tick/retro.ts";
import { resumeStep } from "../../../src/tick/rules.ts";
import { runSteps } from "../../../src/tick/steps.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { MIN, spendRig } from "../../helpers/spend-rig.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const ID = "00000000-0000-4000-8000-0000000000b1";

/** A runner that counts every start, resume and stop. */
class Counting extends StubRunner {
  starts = 0;
  override async start() {
    this.starts++;
    return err<SessionError>({ kind: "start-failed", detail: "counted" });
  }
}

function world() {
  const clock = new FakeClock(NOW);
  const dir = tempDir();
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new Counting();
  const hold = (tool: HeldTool) =>
    appendHold(store, {
      tool,
      until: NOW + HOUR,
      probe_at: null,
      source: "manual",
      text: "limit",
    });
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ok(undefined),
    git: async () => err("no git in this test"),
  };
  const spawnDeps = (over: Partial<SpawnDeps> = {}): SpawnDeps => ({
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    machines: { hq: { slots: 4, engineer_runners: ["claude", "codex"] } },
    ...over,
  });
  /** A gone Engineer of card A-1, on the Claude runner unless `codex`. */
  const gone = (
    codex = false,
    over: Partial<NewSession> = {},
    reason: ExitReason | null = "stop",
  ) => {
    store.insertSession({
      session_id: ID,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: ID,
      cwd: dir,
      status: "running",
      started_at: NOW - HOUR,
      launch_runner: codex ? "codex" : "claude",
      ...over,
    });
    store.recordSessionExit(ID, reason);
  };
  return { store, runner, hold, life, spawnDeps, gone, dir, clock };
}

const CODEX: SpawnRequest["launch"] = { runner: "codex", provider: "codex" };

type World = ReturnType<typeof world>;

const targets: readonly [string, SessionTarget][] = [
  ["an Engineer", { role: "engineer", card: "A-1" }],
  ["a lead", { role: "tl", project: "p" }],
  ["a retro", { role: "retro", period: "2026-12-08" }],
  ["a verifier", { role: "engineer", card: "A-1", verifier: true }],
];

async function start(
  w: World,
  target: SessionTarget,
  over: Partial<SpawnDeps> = {},
  launch?: SpawnRequest["launch"],
) {
  if (target.role === "engineer" && target.verifier === true)
    w.store.finishLanding({
      card_id: CardId.parse("A-1"),
      commit: "a".repeat(40),
      connection: "c",
      repo: "r",
      merge_time: NOW,
      card_class: "1-3",
    });
  return spawnSession(
    {
      target,
      prompt: undefined,
      cwd: w.dir,
      env: {},
      project: "p",
      repo: null,
      ...(launch === undefined ? {} : { launch }),
    },
    w.spawnDeps(over),
  );
}

const refusal = (res: Awaited<ReturnType<typeof start>>) =>
  res.ok ? null : "detail" in res.error ? res.error.detail : null;

describe("a start of a held provider", () => {
  test.each(targets)(
    "%s calls the runner zero times and names the tool and time",
    async (_n, t) => {
      const w = world();
      w.hold("claude");
      const res = await start(w, t);
      expect(res.ok).toBe(false);
      const detail = refusal(res) ?? "";
      expect(detail).toStartWith("provider-held: claude is held, until ");
      expect(detail).toContain(new Date(NOW + HOUR).toISOString());
      expect(w.runner.starts).toBe(0);
      expect(w.store.eventsOfKind("tick.launch")).toHaveLength(0);
    },
  );

  test("a Codex start runs while only Claude is held", async () => {
    const w = world();
    w.hold("claude");
    const t: SessionTarget = { role: "engineer", card: "A-1" };
    expect(refusal(await start(w, t, {}, CODEX)) ?? "").not.toContain("provider-held");
  });

  test("a Codex Engineer start is refused while Codex is held, and a Claude start is not", async () => {
    const w = world();
    w.hold("codex");
    const codex: SessionTarget = { role: "engineer", card: "A-1" };
    expect(refusal(await start(w, codex, {}, CODEX)) ?? "").toStartWith(
      "provider-held: codex is held",
    );
    expect(w.runner.starts).toBe(0);
    expect(refusal(await start(w, { role: "tl", project: "p" })) ?? "").not.toContain(
      "provider-held",
    );
  });

  test("a worker keeps today's behaviour", async () => {
    const w = world();
    w.hold("claude");
    const res = await start(w, { role: "tl", project: "p" }, { onWorker: true });
    expect(refusal(res) ?? "").not.toContain("provider-held");
  });
});

describe("a resume of a held provider", () => {
  test("`devd resume` is refused with the same detail and calls the runner zero times", async () => {
    const w = world();
    w.gone();
    w.hold("claude");
    const res = await resumeSession({ session: "eng:A-1", message: "go", env: {} }, w.life);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error.kind === "refused" ? res.error.reason : "").toStartWith(
      "provider-held: claude is held, until ",
    );
    expect(w.runner.resumes).toHaveLength(0);
    expect(w.runner.stops).toHaveLength(0);
    expect(w.store.resumeBackoff(ID)).toBeNull();
  });

  test("a resume goes ahead once the hold ends", async () => {
    const w = world();
    w.gone();
    w.hold("claude");
    const row = w.store.getSession(ID);
    if (row === null) throw new Error("row");
    expect((await prepareResume(row, w.life)).refusal).not.toBeNull();
    w.clock.advance(HOUR + 61_000);
    expect((await prepareResume(row, w.life)).refusal).toBeNull();
  });

  test("a Codex session is held by Codex only", async () => {
    const w = world();
    w.gone(true);
    const row = w.store.getSession(ID);
    if (row === null) throw new Error("row");
    w.hold("claude");
    expect((await prepareResume(row, w.life)).refusal).toBeNull();
    w.hold("codex");
    expect((await prepareResume(row, w.life)).refusal).toStartWith("provider-held: codex is held");
    const res = await resumeSession({ session: "eng:A-1", message: "go", env: {} }, w.life);
    expect(res.ok).toBe(false);
    expect(w.runner.resumes).toHaveLength(0);
    expect(w.store.resumeBackoff(ID)).toBeNull();
  });

  test("a worker (recoverSessions off) is not refused", async () => {
    const w = world();
    w.gone();
    w.hold("claude");
    const row = w.store.getSession(ID);
    if (row === null) throw new Error("row");
    expect((await prepareResume(row, { ...w.life, recoverSessions: false })).refusal).toBeNull();
  });

  test("message recovery of a gone session resumes and stops nothing", async () => {
    const w = world();
    w.gone(false, {}, "ended");
    w.store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: "r",
      state_name: "In Progress",
      url: "",
      refreshed_at: NOW,
    });
    w.hold("claude");
    w.store.addMessage({ kind: "session-ask", type: "ask", from: "tl:p", to: ID, text: "hi?" });
    const warnings = await recoverSessionsLocked(w.life, {}, ID);
    expect(warnings.join("\n")).toContain("provider-held: claude is held");
    expect(w.runner.resumes).toHaveLength(0);
    expect(w.runner.stops).toHaveLength(0);
    expect(w.store.resumeBackoff(ID)).toBeNull();
  });
});

describe("a restart after a stop", () => {
  test("a hold stored after the stop does not refuse the restart", async () => {
    const w = world();
    w.gone();
    const row = w.store.getSession(ID);
    if (row === null) throw new Error("row");
    // The caller passed the hold before it stopped the session; the hold is stored since.
    const first = await prepareResume(row, w.life);
    expect(first.refusal).toBeNull();
    w.hold("claude");
    expect((await prepareResume(row, w.life, undefined, first)).refusal).toBeNull();
    expect((await prepareResume(row, w.life, undefined, undefined, true)).refusal).toBeNull();
    expect((await prepareResume(row, w.life)).refusal).toStartWith("provider-held:");
  });

  test("message recovery of a live session resumes when a hold is stored in its stop", async () => {
    const w = world();
    w.store.insertSession({
      session_id: "bbbbbbbb-0000-0000-0000-000000000000",
      name: "eng:A-2",
      role: "engineer",
      card_id: "A-2",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "live",
      cwd: w.dir,
      status: "running",
      started_at: NOW - HOUR,
      launch_runner: "claude",
    });
    w.store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-2"),
      title: "t",
      state_id: "r",
      state_name: "In Progress",
      url: "",
      refreshed_at: NOW,
    });
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "eng:A-2",
      text: "hi?",
    });
    w.clock.advance(HOUR);
    const stop = w.runner.stop.bind(w.runner);
    w.runner.stop = async (ref) => {
      const res = await stop(ref);
      w.hold("claude");
      return res;
    };
    w.runner.activity = async () => ok({ quiet_s: 600, tool_running: false });
    await recoverSessionsLocked(w.life, {}, "eng:A-2");
    expect(w.runner.stops).toHaveLength(1);
    expect(w.runner.resumes).toHaveLength(1);
  });
});

const NOTES =
  "## Done\nx\n## Decisions and why\ny\n## Open\nz\n## Files changed\nf\n## Next commands\nn\n";

/** An idle Engineer of C-1 at 130,000 tokens, with accepted phase notes when `notes`, else at 450,000. */
function limitRig(notes: boolean) {
  const r = spendRig({ engineer: { max_context_tokens: 400_000 } });
  let resumes = 0;
  const resume = r.runner.resume.bind(r.runner);
  r.runner.resume = async (ref) => {
    resumes++;
    return resume(ref);
  };
  r.runner.activity = async () => ok({ quiet_s: 60, tool_running: false });
  const id = r.session("eng:C-1", "engineer", "C-1");
  r.turnOf(id, "m-lo", notes ? 0.13 : 0.45, 2);
  if (notes) {
    const path = join(r.home, "handoff", "C-1", "1.md");
    mkdirSync(join(r.home, "handoff", "C-1"), { recursive: true });
    writeFileSync(path, NOTES);
    r.store.appendEvent("engineer.phase-handoff-ready", {
      card: "C-1",
      session: id,
      conversation: id,
      context: 130_000,
      path,
    });
  }
  const hold = () =>
    appendHold(r.store, {
      tool: "claude",
      until: r.clock.now() + HOUR,
      probe_at: null,
      source: "manual",
      text: "limit",
    });
  return { ...r, id, hold, resumes: () => resumes };
}

describe.each([
  ["the context limit restart", false],
  ["the phase handoff", true],
])("%s", (_name, notes) => {
  test("stops nothing while claude is held, and runs after the hold", async () => {
    const r = limitRig(notes);
    r.hold();
    await stopContextLimit(r.ctx(), "p");
    expect(r.runner.stops).toEqual([]);
    expect(r.resumes()).toBe(0);
    r.clock.advance(HOUR + 2 * MIN);
    await stopContextLimit(r.ctx(), "p");
    expect(r.runner.stops).toEqual([r.id]);
    expect(r.resumes()).toBe(1);
  });

  test("a hold stored between the stop and the restart does not refuse the restart", async () => {
    const r = limitRig(notes);
    const stop = r.runner.stop.bind(r.runner);
    r.runner.stop = async (ref, ...rest) => {
      const stopped = await stop(ref, ...rest);
      r.hold();
      return stopped;
    };
    await stopContextLimit(r.ctx(), "p");
    expect(r.runner.stops).toEqual([r.id]);
    expect(r.resumes()).toBe(1);
  });
});

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** One tick pass over a ready card; the spawn seam answers with `stderr` and exit code 1 or 0. */
function tickWorld() {
  const w = world();
  const keyFile = join(w.dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const config: Config = {
    linear: { key_file: keyFile },
    connections: {
      c1: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r1", connection: "c1" } },
    tick: { auto_spawn: true },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
    maxEngineers: 4,
  };
  const tracker = new FakeTracker(STATES);
  passTodoCards(tracker, (f) => f(w.store));
  tracker.put("P-1", "Todo", "ready p");
  const { factory } = fakeFactory({ c1: tracker });
  addLiveTl(w.store, ["p"], w.clock.now(), w.runner);
  const argvs: string[][] = [];
  const spawnSeam = { stderr: "", exitCode: 0 };
  const ctxOf = async (): Promise<TickCtx> => {
    const calls = new TickCalls(w.clock, { rowsMs: 1000 });
    calls.holdBack(1);
    const ctx: TickCtx = {
      config,
      tracker: calls.tracker(factory),
      unlocked: async (body) => body(),
      lockLost: null,
      store: w.store,
      life: w.life,
      version: "0.0.0",
      env: { HOME: w.dir, K: "key" },
      calls,
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        spawn: async (argv: readonly string[]) => {
          argvs.push([...argv]);
          return { exitCode: spawnSeam.exitCode, stdout: "", stderr: spawnSeam.stderr };
        },
        worker: {
          live: async () => {
            throw new Error("no worker");
          },
          stopUnit: async () => {
            throw new Error("no worker");
          },
        },
      },
      escalation: { to: [], afterTicks: 1 },
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
      phase: () => undefined,
    };
    return ctx;
  };
  const pass = async () => {
    const ctx = await ctxOf();
    if (ctx.calls === undefined) throw new Error("no calls");
    const steps = passSteps(ctx, config, ctx.calls).filter(
      (x) => x.name.startsWith("project:") || x.name.startsWith("maintenance:"),
    );
    await runSteps(ctx, steps);
  };
  return { ...w, argvs, spawnSeam, pass, ctx: ctxOf };
}

describe("the tick start of a held provider", () => {
  test("a held refusal of the start is a skip, not a failed launch", async () => {
    const t = tickWorld();
    t.hold("claude");
    t.spawnSeam.exitCode = 1;
    t.spawnSeam.stderr = `devd spawn: refused: provider-held: claude is held, until ${new Date(NOW + HOUR).toISOString()}\n`;
    await t.pass();
    await t.pass();
    expect(t.argvs.length).toBeGreaterThan(0);
    const skipped = t.store.eventsOfKind("tick.start-skipped").map((e) => e.data.reason);
    expect(skipped).toContain("provider-held");
    expect(t.store.eventsOfKind("tick.launch")).toHaveLength(0);
    expect(t.store.eventsOfKind("tick.start-attempt")).toHaveLength(0);
    expect(t.store.eventsOfKind("tick.error")).toHaveLength(0);
    expect(t.store.pendingMessages(["tl:p"])).toHaveLength(0);
  });

  test("any other refusal still counts as a failed start", async () => {
    const t = tickWorld();
    t.spawnSeam.exitCode = 1;
    t.spawnSeam.stderr = "devd spawn: refused: no space\n";
    await t.pass();
    expect(t.store.eventsOfKind("tick.start-skipped").map((e) => e.data.reason)).not.toContain(
      "provider-held",
    );
    expect(
      t.store.eventsOfKind("tick.launch").length +
        t.store.eventsOfKind("tick.start-attempt").length,
    ).toBeGreaterThan(0);
  });
});

describe("the tick resume of a held provider", () => {
  test("a crash resume waits: no backoff, no refusal cap, no stop, no runner call", async () => {
    const t = tickWorld();
    t.gone(false, {}, null);
    t.hold("claude");
    t.spawnSeam.exitCode = 0;
    const session = t.store.getSession(ID);
    if (session === null) throw new Error("row");
    const ctx = await t.ctx();
    for (let i = 0; i < 4; i++) {
      t.clock.advance(MIN);
      await resumeStep(ctx, "p", { session, card: "A-1", key: "crash:1" }, "m", "crash");
    }
    expect(t.runner.resumes).toHaveLength(0);
    expect(t.runner.stops).toHaveLength(0);
    expect(t.store.resumeBackoff(ID)).toBeNull();
    expect(ctx.resumed.held).toBe("prepare-refused");
    expect(t.store.eventsOfKind("tick.error")).toHaveLength(0);
    expect(t.store.eventsOfKind("tick.blocker").map((e) => e.data.kind)).not.toContain(
      "resume-refused-cap",
    );
    t.clock.advance(HOUR);
    await resumeStep(ctx, "p", { session, card: "A-1", key: "crash:1" }, "m", "crash");
    expect(ctx.resumed.held).not.toBe("prepare-refused");
  });
});

describe("the retro start of a held provider", () => {
  test("a held refusal is a deferral that uses no try, any other refusal is a result", async () => {
    const t = tickWorld();
    t.spawnSeam.exitCode = 1;
    t.spawnSeam.stderr = "devd spawn: refused: provider-held: claude is held, until later\n";
    const deps = retroDepsOf(await t.ctx());
    const held = await deps.spawn(["spawn", "retro"], "/r1").catch((e: unknown) => e);
    expect(held).toBeInstanceOf(TickCallError);
    expect(held instanceof TickCallError && held.deferral).toBe(true);
    t.spawnSeam.stderr = "devd spawn: refused: no space\n";
    expect((await deps.spawn(["spawn", "retro"], "/r1")).exitCode).toBe(1);
  });
});
