/** A stopped Engineer resumes when its typed stop condition holds, read each pass from current state. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionError } from "../../../src/sessions/runner.ts";
import { openWaitStops } from "../../../src/tick/open-wait.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000e1";
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** One running Engineer of card A-1; `pass` runs the rules of the project p once, a minute later. */
function world(
  opts: {
    version?: () => string;
    runner?: StubRunner;
    afterWake?: (w: { store: Store }) => void;
    rows?: object[];
  } = {},
) {
  const dir = tempDir("devd-level-");
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      pmv_environment: { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" },
    }),
  );
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ projects: { p: { repo } } }));
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = opts.runner ?? new StubRunner();
  insertOpen(store, {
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
    started_at: T0,
  });
  runner.status_.set(ID, "running");
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => {
      const done = await body();
      opts.afterWake?.({ store });
      return done;
    },
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ rows: opts.rows ?? [] }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
      httpGet: async () => ({ status: 200, body: opts.version?.() ?? "no commit here" }),
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async (minutes = 1) => {
    clock.advance(minutes * MIN);
    await produceRules("p", ctx);
  };
  const kinds = (kind: string) => store.eventsOfKind(kind);
  const stops = () => kinds("tick.wait-stop");
  /** The resumes of the session that carry the id of a stop. */
  const resumesOf = (stop: number) => kinds("session.resume").filter((e) => e.data.stop === stop);
  return { store, clock, runner, ctx, pass, kinds, stops, resumesOf, dir };
}

type World = ReturnType<typeof world>;

/** States a wait, runs a pass that stops the session, and returns the id of its stop. */
async function stopped(w: World, until: string, minutes: number | null = null) {
  w.store.setWait(ID, "waiting for the thing", minutes, until);
  await w.pass();
  expect(w.runner.stops).toEqual([ID]);
  const [stop] = w.stops();
  if (stop === undefined) throw new Error("no stop written");
  return stop;
}

describe("each condition kind resumes the session once, on the pass after it holds", () => {
  const cases: {
    kind: string;
    until: (w: World) => string;
    clear: (w: World, ref: string) => void;
    version?: () => string;
  }[] = [
    {
      kind: "command",
      until: () => "command:verify",
      clear: (w) =>
        w.store.appendEvent("command.ok", {
          session: ID,
          card: "A-1",
          command: "verify",
          key: "A-1|verify",
        }),
    },
    {
      kind: "dependency",
      until: () => "dependency:B-2",
      clear: (w) => w.store.appendEvent("card.done", { card: "B-2" }),
    },
    {
      kind: "reply",
      until: (w) =>
        `reply:${w.store.addMessage({
          kind: "session-ask",
          type: "ask",
          from: ID,
          to: "tl:p",
          text: "which way?",
        })}`,
      clear: (w, ref) => {
        w.store.addMessage({
          kind: "session-answer",
          type: "message",
          from: "tl:p",
          to: ID,
          text: "left",
          reply_to: Number(ref),
        });
      },
    },
    {
      kind: "need",
      until: () => "need:7",
      clear: (w) => w.store.appendEvent("owner_need.met", { need: 7 }),
    },
  ];
  for (const c of cases)
    test(c.kind, async () => {
      const w = world();
      const until = c.until(w);
      const stop = await stopped(w, until);
      expect(stop.data.condition).toEqual({ kind: c.kind, ref: until.split(":")[1] ?? "" });
      // No duration was stated: the deadline is null, not 0.
      expect(stop.data.until).toBeNull();
      await w.pass();
      expect(w.runner.resumes).toEqual([]);
      expect(w.kinds("tick.stop-cleared")).toEqual([]);
      c.clear(w, until.split(":")[1] ?? "");
      await w.pass();
      const cleared = w.kinds("tick.stop-cleared");
      expect(cleared).toHaveLength(1);
      expect(cleared[0]?.data).toMatchObject({ stop: stop.id, session: ID, source: c.kind });
      expect(w.resumesOf(stop.id)).toHaveLength(1);
      expect(w.runner.resumes).toEqual([ID]);
      await w.pass();
      await w.pass();
      expect(w.resumesOf(stop.id)).toHaveLength(1);
      expect(w.kinds("tick.stop-cleared")).toHaveLength(1);
      expect(openWaitStops(w.ctx).size).toBe(0);
    });

  test("deploy", async () => {
    let shown = "no commit here";
    const w = world({ version: () => shown });
    const stop = await stopped(w, `deploy:p@${COMMIT}`);
    await w.pass();
    expect(w.kinds("tick.stop-cleared")).toEqual([]);
    shown = `${COMMIT}\n`;
    await w.pass();
    expect(w.kinds("tick.stop-cleared")[0]?.data).toMatchObject({
      stop: stop.id,
      source: "deploy",
    });
    expect(w.resumesOf(stop.id)).toHaveLength(1);
    await w.pass();
    expect(w.resumesOf(stop.id)).toHaveLength(1);
  });

  test("the deadline, when the condition never holds", async () => {
    const w = world();
    const stop = await stopped(w, "reply:1", 10);
    await w.pass(5);
    expect(w.runner.resumes).toEqual([]);
    await w.pass(6);
    expect(w.kinds("tick.stop-cleared")[0]?.data).toMatchObject({
      stop: stop.id,
      source: "deadline",
    });
    expect(w.resumesOf(stop.id)).toHaveLength(1);
    expect(w.kinds("tick.wait-resume")).toEqual([]);
  });
});

describe("AGX-340 replay: the command ended between the declaration and the stop", () => {
  const replay = async (end: (w: World, declared: number) => void) => {
    const w = world();
    w.store.appendEvent("verify.started", { card: "A-1" });
    w.store.setWait(ID, "own full verify", 30, "command:verify");
    const declared = w.clock.now();
    w.clock.advance(8 * MIN + 46_000);
    end(w, declared);
    w.clock.advance(9_000);
    await w.pass(0);
    return w;
  };
  const verifyOk = (w: World) =>
    w.store.appendEvent("command.ok", {
      session: ID,
      card: "A-1",
      command: "verify",
      key: "A-1|verify",
    });

  test("the session is not stopped: the wait ends where it is", async () => {
    const w = await replay((x) => verifyOk(x));
    expect(w.runner.stops).toEqual([]);
    expect(w.stops()).toEqual([]);
    expect(w.kinds("tick.wait-met")).toHaveLength(1);
    await w.pass(1);
    expect(w.kinds("tick.stop-cleared")).toEqual([]);
  });

  test("a command older than the declaration, another command, another card: not cleared", async () => {
    const w = world();
    w.store.appendEvent("command.ok", { session: ID, card: "A-1", command: "verify", key: "k" });
    w.clock.advance(MIN);
    w.store.setWait(ID, "own full verify", 30, "command:verify");
    w.store.appendEvent("command.ok", { session: ID, card: "A-1", command: "review", key: "k" });
    w.store.appendEvent("command.ok", { session: ID, card: "Z-9", command: "verify", key: "k" });
    await w.pass();
    await w.pass();
    await w.pass();
    expect(w.kinds("tick.stop-cleared")).toEqual([]);
    expect(w.runner.resumes).toEqual([]);
  });

  test("with a gate of the resume active, the stop is held once and resumes when it clears", async () => {
    // The command ends after the stop, so the stop is open when its condition holds.
    const w = await replay(() => {});
    expect(w.runner.stops).toEqual([ID]);
    const project = w.ctx.config.projects?.p;
    if (project === undefined) throw new Error("no project");
    project.issue_allowlist = ["Z-9"];
    verifyOk(w);
    await w.pass();
    const held = w.kinds("tick.resume-held");
    expect(held).toHaveLength(1);
    expect(held[0]?.data).toMatchObject({ session: ID, why: "not-listed" });
    expect(w.runner.resumes).toEqual([]);
    expect(w.kinds("session.resume")).toEqual([]);
    delete project.issue_allowlist;
    await w.pass();
    expect(w.runner.resumes).toEqual([ID]);
    expect(w.kinds("tick.resume-held")).toHaveLength(1);
  });
});

describe("a stop with no readable condition", () => {
  const blockers = (w: World) => w.store.listBlockers({ all: true });

  test("one blocker after the escalation deadline naming the stop reason, and no second one", async () => {
    const w = world();
    const stop = await stopped(w, "dependency:B-2");
    // No tracker connection: the condition cannot be read.
    await w.pass(20);
    expect(blockers(w)).toEqual([]);
    await w.pass(230);
    expect(blockers(w)).toHaveLength(1);
    expect(blockers(w)[0]).toMatchObject({ card: "A-1", cause: `stop-overdue.${stop.id}` });
    expect(blockers(w)[0]?.detail).toContain("waiting for the thing");
    await w.pass(10);
    await w.pass(10);
    expect(blockers(w)).toHaveLength(1);
    expect(w.runner.resumes).toEqual([]);
  });

  test("a stop row with no typed condition and no deadline gets the same single record", async () => {
    const w = world();
    w.store.recordSessionExit(ID, null);
    w.store.appendEvent("tick.wait-stop", {
      session: ID,
      card: "A-1",
      project: "p",
      reason: "old",
    });
    await w.pass();
    await w.pass(250);
    await w.pass(10);
    expect(blockers(w)).toHaveLength(1);
    expect(w.runner.resumes).toEqual([]);
  });

  test("a later deadline: the condition turns readable and satisfied, and one resume follows", async () => {
    const w = world();
    const stop = await stopped(w, "dependency:B-2", 300);
    await w.pass(250);
    expect(blockers(w)).toHaveLength(1);
    w.store.appendEvent("card.done", { card: "B-2" });
    await w.pass();
    await w.pass();
    expect(w.resumesOf(stop.id)).toHaveLength(1);
    expect(blockers(w)).toHaveLength(1);
  });

  test("a deadline before the escalation deadline resumes by time with no blocker", async () => {
    const w = world();
    const stop = await stopped(w, "dependency:B-2", 10);
    await w.pass(11);
    expect(w.resumesOf(stop.id)).toHaveLength(1);
    expect(blockers(w)).toEqual([]);
  });
});

describe("older stops", () => {
  test("a legacy timed stop resumes at its deadline and closes by the id on the resume", async () => {
    const w = world();
    w.store.recordSessionExit(ID, null);
    const id = w.store.appendEvent("tick.wait-stop", {
      session: ID,
      card: "A-1",
      project: "p",
      until: w.clock.now() + 10 * MIN,
      reason: "old wait",
    });
    await w.pass(5);
    expect(w.runner.resumes).toEqual([]);
    await w.pass(6);
    expect(w.kinds("tick.stop-cleared")[0]?.data).toMatchObject({ stop: id, source: "deadline" });
    expect(w.resumesOf(id)).toHaveLength(1);
    await w.pass();
    await w.pass();
    expect(w.resumesOf(id)).toHaveLength(1);
    expect(openWaitStops(w.ctx).size).toBe(0);
  });

  test("a stop closed by an old tick.wait-resume is not open again after a new stop", () => {
    const w = world();
    w.store.recordSessionExit(ID, null);
    w.store.appendEvent("tick.wait-stop", { session: ID, card: "A-1", until: 1, reason: "a" });
    w.store.appendEvent("tick.wait-resume", { session: ID, card: "A-1" });
    expect(openWaitStops(w.ctx).size).toBe(0);
  });
});

describe("a competing rule cannot resume a stop before its condition clears", () => {
  const gone = [{ card_id: "A-1", machine: "hq", attention: "gone", exit_reason: null }];

  test("the crash rule is held by the stop while its condition does not hold", async () => {
    const w = world({ rows: gone });
    await stopped(w, "command:verify");
    for (let i = 0; i < 3; i++) await w.pass(40);
    expect(w.runner.resumes).toEqual([]);
    expect(w.kinds("session.resume")).toEqual([]);
    expect(w.kinds("tick.stop-cleared")).toEqual([]);
  });

  test("a clear is resumed once even with the crash rule scanning the same row", async () => {
    const w = world({ rows: gone });
    const stop = await stopped(w, "command:verify");
    w.store.appendEvent("command.ok", { session: ID, card: "A-1", command: "verify", key: "k" });
    await w.pass(40);
    await w.pass(40);
    expect(w.resumesOf(stop.id)).toHaveLength(1);
    expect(w.kinds("session.resume")).toHaveLength(1);
  });
});

describe("a crash between the intent and the stop of the session", () => {
  test("the next pass stops the live session once, even after the deadline, and one resume follows", async () => {
    const w = world();
    w.store.setWait(ID, "the thing", 5, "reply:1");
    const row = w.store.getSession(ID);
    // The intent is written; the process died before the session was stopped.
    const intent = w.store.appendEvent("tick.wait-stop", {
      session: ID,
      card: "A-1",
      project: "p",
      until: (row?.wait_started_at ?? 0) + 5 * MIN,
      reason: "the thing",
      started: row?.wait_started_at ?? 0,
      rule: "waiting",
      condition: { kind: "reply", ref: "1" },
    });
    w.clock.advance(6 * MIN);
    await w.pass();
    expect(w.runner.stops).toEqual([ID]);
    expect(w.stops()).toHaveLength(1);
    await w.pass();
    expect(w.resumesOf(intent)).toHaveLength(1);
    expect(w.stops()).toHaveLength(1);
  });
});

/** Another session of the project, for a test of slots. */
function addSession(w: World, id: string, card: string, verifier: boolean, status = "running") {
  insertOpen(w.store, {
    session_id: id,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: w.dir,
    status: status === "running" ? "running" : "running",
    started_at: 2_000,
    ...(verifier ? { verifier: true } : {}),
  });
  w.runner.status_.set(id, "running");
}

describe("each gate of the resume holds a cleared stop once, and the stop resumes when the gate clears", () => {
  const clear = (w: World) =>
    w.store.appendEvent("command.ok", { session: ID, card: "A-1", command: "verify", key: "k" });

  test("a stopped TL", async () => {
    const w = world();
    const tl = "00000000-0000-4000-8000-0000000000a1";
    w.store.insertSession({
      session_id: tl,
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: tl,
      cwd: w.dir,
      status: "running",
      started_at: 1,
    });
    w.store.recordSessionExit(tl, "stop");
    const stop = await stopped(w, "command:verify");
    clear(w);
    await w.pass();
    await w.pass();
    expect(w.kinds("tick.resume-held").map((e) => e.data.why)).toEqual(["project-stopped"]);
    expect(w.kinds("session.resume")).toEqual([]);
    w.store.markSessionResumed(tl);
    await w.pass();
    expect(w.resumesOf(stop.id)).toHaveLength(1);
    expect(w.kinds("tick.resume-held")).toHaveLength(1);
  });

  test("a failed wake leaves the stop open and the next pass retries", async () => {
    class Flaky extends StubRunner {
      fail = true;
      override async resume(s: Parameters<StubRunner["resume"]>[0]) {
        if (this.fail) return err<SessionError>({ kind: "resume-failed", detail: "boom" });
        return super.resume(s);
      }
    }
    const runner = new Flaky();
    const w = world({ runner });
    const stop = await stopped(w, "command:verify");
    clear(w);
    await w.pass();
    expect(w.kinds("session.resume")).toEqual([]);
    runner.fail = false;
    // Past the backoff of the refusal.
    await w.pass(40);
    expect(w.resumesOf(stop.id)).toHaveLength(1);
  });

  test("a park made during the wake holds, writes one hold and no resume", async () => {
    let park = false;
    const w = world({
      afterWake: ({ store }) => {
        if (park)
          store.appendEvent("card.parked", {
            card: "A-1",
            project: "p",
            reason: "operator",
            by: "owner",
            until: null,
          });
      },
    });
    const stop = await stopped(w, "command:verify");
    clear(w);
    park = true;
    await w.pass();
    await w.pass();
    expect(w.kinds("tick.resume-held").map((e) => e.data.why)).toEqual(["parked"]);
    expect(w.kinds("session.resume")).toEqual([]);
    expect(stop.id).toBeGreaterThan(0);
  });

  test("a newer stop that appears during the wake blocks the resume", async () => {
    let newer = false;
    const w = world({
      afterWake: ({ store }) => {
        if (!newer) return;
        newer = false;
        store.appendEvent("tick.wait-stop", {
          session: ID,
          card: "A-1",
          project: "p",
          until: null,
          reason: "later",
          started: 1,
          rule: "waiting",
          condition: { kind: "reply", ref: "99" },
        });
      },
    });
    await stopped(w, "command:verify");
    clear(w);
    newer = true;
    await w.pass();
    expect(w.kinds("session.resume")).toEqual([]);
    expect(w.kinds("tick.resume-held").map((e) => e.data.why)).toEqual(["newer-stop"]);
  });

  test("a card that ends during the wake, while its condition holds, is not resumed", async () => {
    let done = false;
    const w = world({
      afterWake: ({ store }) => {
        // The card end ends the session and closes its stop in one step.
        if (done) store.endCard("A-1", "done");
      },
    });
    await stopped(w, "command:verify");
    clear(w);
    done = true;
    await w.pass();
    await w.pass();
    expect(w.kinds("session.resume")).toEqual([]);
    expect(w.kinds("tick.resume-held")).toEqual([]);
    expect(w.store.getSession(ID)).toMatchObject({ state: "ended", substate: "card-closed" });
  });

  test("overlapping passes resume once", async () => {
    const w = world();
    const stop = await stopped(w, "command:verify");
    clear(w);
    await Promise.all([w.pass(0), w.pass(0)]);
    expect(w.resumesOf(stop.id)).toHaveLength(1);
    expect(w.runner.resumes).toEqual([ID]);
  });

  test("a card already parked at the start of the pass is not resumed: one named hold", async () => {
    const w = world();
    await stopped(w, "command:verify");
    clear(w);
    w.store.appendEvent("card.parked", {
      card: "A-1",
      project: "p",
      reason: "operator",
      by: "owner",
      until: null,
    });
    await w.pass();
    await w.pass();
    expect(w.kinds("tick.resume-held").map((e) => e.data.why)).toEqual(["parked"]);
    expect(w.kinds("session.resume")).toEqual([]);
  });
});

describe("verifier stops on HQ compete for the free slot", () => {
  const V1 = "00000000-0000-4000-8000-0000000000c1";
  const V2 = "00000000-0000-4000-8000-0000000000c2";

  test("one resumes, the other writes one hold with the reason no slot", async () => {
    const w = world();
    // The Engineer of the world is not part of this test: end it.
    w.store.recordSessionExit(ID, "stop");
    addSession(w, V1, "B-1", true);
    addSession(w, V2, "C-1", true);
    for (const { id, card, need } of [
      { id: V1, card: "B-1", need: 1 },
      { id: V2, card: "C-1", need: 2 },
    ]) {
      w.store.setWait(id, `deploy of ${card}`, null, `need:${need}`);
      w.store.recordSessionExit(id, null);
    }
    w.store.appendEvent("owner_need.met", { need: 1 });
    w.store.appendEvent("owner_need.met", { need: 2 });
    await w.pass();
    const resumed = w.kinds("session.resume").filter((e) => e.data.stop !== undefined);
    expect(resumed).toHaveLength(1);
    const held = w.kinds("tick.resume-held");
    expect(held).toHaveLength(1);
    expect(held[0]?.data.why).toBe("no-slot");
    await w.pass();
    expect(w.kinds("tick.resume-held")).toHaveLength(1);
    // The slot frees: the other one resumes.
    const first = String(resumed[0]?.data.session);
    w.store.recordSessionExit(first, null);
    await w.pass();
    expect(w.kinds("session.resume").filter((e) => e.data.stop !== undefined)).toHaveLength(2);
  });
});

test("a block whose ask was answered before the stop write still resumes on that reply", async () => {
  const w = world();
  const ask = w.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ID,
    to: "tl:p",
    text: "need a key\nCard: A-1; project: p",
  });
  w.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: ID,
    text: "use this one",
    reply_to: ask,
  });
  w.store.recordOutcome({
    outcome_id: "o-early",
    card: "A-1",
    session_id: ID,
    attempt: 0,
    form: "blocked",
    reason: "blocked",
    data: { card: "A-1", session: ID, reason: "need a key", ask: String(ask) },
  });
  const [stop] = w.stops();
  expect(stop?.data.condition).toEqual({ kind: "reply", ref: String(ask) });
  await w.pass();
  expect(w.resumesOf(stop?.id ?? 0)).toHaveLength(1);
});
