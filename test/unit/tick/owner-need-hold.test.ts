/** A card with an unmet owner need is held: no start, no resume, no nudge, no stall finding. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { addOwnerNeed, meetOwnerNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import type { CheckOutcome } from "../../../src/core/owner-need-check.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { TickCalls, TickDeferred } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const SID = "00000000-0000-4000-8000-000000000001";
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

type Opts = {
  /** The scan rows each pass reads. */
  readonly rows?: readonly object[];
  /** Whether the machine `w1` has the variable set; absent means the machine has no worker. */
  /** The Engineer slots of the machine; default 1. */
  readonly slots?: number;
  readonly workerSet?: { value: boolean; throws?: boolean };
  /** The machine check never answers and uses up the pass budget, as a stuck machine does. */
  readonly stuckCheck?: boolean;
  /** The seam that runs a need's check command. */
  readonly runCheck?: (machine: string, command: string) => Promise<CheckOutcome>;
};

function world(opts: Opts = {}) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const config: Config = {
    linear: { key_file: keyFile },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" }, q: { repo: "/q", connection: "c" } },
    tick: { auto_spawn: true },
    machines: { hq: { slots: opts.slots ?? 1 } },
    maxEngineers: opts.slots ?? 1,
  };
  const wt = join(dir, "wt");
  mkdirSync(wt);
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  insertOpen(store, {
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: wt,
    status: "running",
    started_at: START,
  });
  runner.status_.set(SID, "running");
  fake.put("A-1", "In Progress", "held card");
  fake.put("B-1", "Todo", "ready card");
  addLiveTl(store, ["p"], clock.now(), runner);
  const calls = new TickCalls(clock, { budgetMs: 60_000, callMs: 30_000 });
  const rawLife: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: config.machines ?? {},
    maxEngineers: opts.slots ?? 1,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const life = opts.stuckCheck === true ? calls.life(rawLife) : rawLife;
  const wrapWorker = (w: TickCtx["seams"]["worker"]) =>
    opts.stuckCheck === true ? calls.worker(w) : w;
  const spawned: string[] = [];
  const told: { to: string; text: string }[] = [];
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      ...(opts.runCheck === undefined ? {} : { runCheck: opts.runCheck }),
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ rows: opts.rows ?? [] }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      worker: wrapWorker({
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
        ...(opts.workerSet === undefined
          ? {}
          : {
              credentialCheck: async () => {
                if (opts.stuckCheck === true) {
                  // The call ends only when the pass budget does.
                  queueMicrotask(() => clock.advance(60_001));
                  return new Promise<never>(() => {});
                }
                if (opts.workerSet?.throws === true) throw new TickDeferred("deadline");
                return ok({ result: "ok", set: opts.workerSet?.value === true });
              },
            }),
      }),
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 1 },
    tell: async (argv) => {
      told.push({ to: String(argv[1]), text: String(argv[2]) });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const flags: unknown[] = [];
  const pass = async (project = "p") => {
    flags.push(...(await produceRules(project, ctx)));
    clock.advance(10 * MIN);
  };
  const need = (
    env: string | null,
    o: { card?: string; machine?: string; project?: string | null; check?: string } = {},
  ) =>
    addOwnerNeed(store, {
      card: o.card ?? "A-1",
      what: "the staging key",
      env,
      machine: o.machine ?? "hq",
      project: o.project === undefined ? "p" : o.project,
      by: "owner",
      ...(o.check === undefined ? {} : { check: o.check }),
    });
  const stopReasons = () => store.eventsOfKind("session.stop-reason").map((e) => e.data.reason);
  return { dir, store, fake, runner, config, clock, spawned, told, flags, pass, need, stopReasons };
}

const forEngineer = (w: ReturnType<typeof world>) => w.told.filter((t) => t.to === "eng:A-1");

describe("a held card", () => {
  test("tells the EM of a new need whose variable is already set", async () => {
    const w = world();
    mkdirSync(join(w.dir, ".devd"), { recursive: true });
    writeFileSync(join(w.dir, ".devd", "engineer.env"), "export STAGING_KEY=abc\n");
    w.need("STAGING_KEY");
    await w.pass();
    expect(unmetOwnerNeeds(w.store)).toEqual([]);
    expect(w.told.filter((t) => t.to === "em")).toHaveLength(1);
  });

  test("does not tell the EM of a credential need under a reported gap, but does for a human-action need", async () => {
    const w = world();
    for (const kind of ["credential", "human-action"])
      w.store.saveGap({
        project: "p",
        cause_kind: kind,
        resource: "r",
        state: "reported",
        cards: ["X-1", "X-2"],
        count_at_report: 2,
        waiting_at: null,
        landed_at: null,
      });
    const add = (kind: string) =>
      addOwnerNeed(w.store, {
        card: "A-1",
        what: kind,
        env: null,
        machine: "hq",
        project: "p",
        by: "owner",
        kind,
        resource: "r",
      });
    add("credential");
    await w.pass();
    expect(w.told.filter((t) => t.to === "em")).toEqual([]);
    expect(unmetOwnerNeeds(w.store)).toHaveLength(1);
    add("human-action");
    await w.pass();
    expect(w.told.filter((t) => t.to === "em")).toHaveLength(1);
  });

  test("tells the EM once about a new need that the owner holds and nobody else", async () => {
    const w = world();
    const id = w.need(null);
    for (let i = 0; i < 3; i++) await w.pass();
    const em = w.told.filter((t) => t.to === "em");
    expect(em).toHaveLength(1);
    expect(em[0]?.text).toContain("A-1");
    expect(em[0]?.text).toContain(`owner-need close ${id}`);
    expect(w.told.filter((t) => t.to === "owner")).toEqual([]);
  });

  test("is not started, its Engineer stops once with the reason, and nothing nudges it", async () => {
    const w = world();
    w.need(null);
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.runner.stops).toEqual([SID]);
    expect(w.stopReasons()).toEqual(["waiting on owner: the staging key"]);
    expect(w.runner.resumes).toEqual([]);
    expect(w.spawned).not.toContain("A-1");
    expect(w.store.getSession(SID)?.stop_reason).toBe("waiting on owner: the staging key");
    expect(w.flags).toEqual([]);
    expect(forEngineer(w)).toEqual([]);
    expect(w.told.filter((t) => t.to !== "tl:p" && t.to !== "em")).toEqual([]);
  });

  test("with a variable is met when the variable is set, then resumes and tells the TL once", async () => {
    const w = world();
    w.need("STAGING_KEY");
    await w.pass();
    await w.pass();
    expect(w.runner.resumes).toEqual([]);
    mkdirSync(join(w.dir, ".devd"), { recursive: true });
    writeFileSync(join(w.dir, ".devd", "engineer.env"), "export STAGING_KEY=abc\n");
    await w.pass();
    await w.pass();
    expect(unmetOwnerNeeds(w.store)).toEqual([]);
    expect(w.runner.resumes).toEqual([SID]);
    expect(w.told.filter((t) => t.to === "tl:p" && t.text.includes("A-1"))).toHaveLength(1);
  });

  test("with no variable stays held across 3 passes and resumes once after `met`", async () => {
    const w = world();
    const id = w.need(null);
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.runner.resumes).toEqual([]);
    expect(meetOwnerNeed(w.store, id, "owner")).toBe(true);
    await w.pass();
    await w.pass();
    expect(w.runner.resumes).toEqual([SID]);
    expect(w.told.filter((t) => t.to === "tl:p" && t.text.includes("A-1"))).toHaveLength(1);
  });
});

describe("a held card with scan rows", () => {
  test("raises no flag for the stopped Engineer over 3 passes", async () => {
    const row = {
      project: "p",
      card_id: "A-1",
      machine: "hq",
      attention: "blocked",
      blocked_reason: "waiting",
      unread_count: 0,
    };
    const w = world({ rows: [row] });
    w.need(null);
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.runner.stops).toEqual([SID]);
    expect(w.flags).toEqual([]);
    expect(w.told.filter((t) => t.to !== "tl:p" && t.to !== "em")).toEqual([]);
    expect(w.store.eventsOfKind("tick.error")).toEqual([]);
  });
});

describe("a need on another machine", () => {
  test("is met when the worker reports the variable set", async () => {
    const set = { value: false };
    const w = world({ workerSet: set });
    w.need("STAGING_KEY", { machine: "w1" });
    await w.pass();
    await w.pass();
    expect(unmetOwnerNeeds(w.store)).toHaveLength(1);
    expect(w.runner.resumes).toEqual([]);
    set.value = true;
    await w.pass();
    await w.pass();
    expect(unmetOwnerNeeds(w.store)).toEqual([]);
    expect(w.runner.resumes).toEqual([SID]);
  });

  test("still stops the Engineer of a held card when the machine check hits its deadline", async () => {
    const w = world({ workerSet: { value: false, throws: true } });
    w.need("STAGING_KEY", { machine: "w1" });
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.runner.stops).toEqual([SID]);
    expect(w.runner.resumes).toEqual([]);
    expect(unmetOwnerNeeds(w.store)).toHaveLength(1);
    expect(w.store.eventsOfKind("tick.error")).toEqual([]);
  });

  test("stops the Engineer before a stuck machine check uses up the pass budget", async () => {
    const w = world({ workerSet: { value: false }, stuckCheck: true });
    w.need("STAGING_KEY", { machine: "w1" });
    await w.pass();
    expect(w.runner.stops).toEqual([SID]);
    expect(unmetOwnerNeeds(w.store)).toHaveLength(1);
    expect(w.store.eventsOfKind("tick.error")).toEqual([]);
  });

  test("stays held when the machine has no worker to ask", async () => {
    const w = world();
    w.need("STAGING_KEY", { machine: "w1" });
    for (let i = 0; i < 3; i++) await w.pass();
    expect(unmetOwnerNeeds(w.store)).toHaveLength(1);
  });
});

describe("a need with no recorded project", () => {
  test("is held and released only by the project of the card's Engineer", async () => {
    const w = world({ slots: 2 });
    const other = "00000000-0000-4000-8000-000000000002";
    mkdirSync(join(w.dir, "wt-q"));
    insertOpen(w.store, {
      session_id: other,
      name: "eng:Q-1",
      role: "engineer",
      card_id: "Q-1",
      project: "q",
      machine: "hq",
      runtime: "fake",
      handle: "h2",
      cwd: join(w.dir, "wt-q"),
      status: "running",
      started_at: START,
    });
    w.runner.status_.set(other, "running");
    w.fake.put("Q-1", "In Progress", "other project card");
    const id = w.need(null, { card: "Q-1", project: null });
    await w.pass("p");
    expect(w.runner.stops).toEqual([]);
    await w.pass("q");
    expect(w.runner.stops).toEqual([other]);
    meetOwnerNeed(w.store, id, "owner");
    await w.pass("p");
    expect(w.told.filter((t) => t.to !== "em" && t.text.includes("Q-1"))).toEqual([]);
    await w.pass("q");
    expect(w.told.filter((t) => t.to === "tl:q" && t.text.includes("Q-1"))).toHaveLength(1);
    expect(w.told.filter((t) => t.to === "tl:p" && t.text.includes("Q-1"))).toEqual([]);
  });
});

describe("a need with a check", () => {
  type Answer = CheckOutcome | "unreachable";
  /** A seam that answers from the list, one per call, and records the calls. */
  function seam(answers: Answer[]) {
    const calls: { machine: string; command: string }[] = [];
    const runCheck = async (machine: string, command: string): Promise<CheckOutcome> => {
      calls.push({ machine, command });
      const a = answers.shift() ?? { exit: 1, timedOut: false };
      if (a === "unreachable") throw new Error("no route to host");
      return a;
    };
    return { calls, runCheck };
  }
  const events = (w: ReturnType<typeof world>) => w.store.eventsOfKind("owner_need.met");

  test("only exit 0 meets the need, by devd; the other results leave it open and the pass goes on", async () => {
    const answers: Answer[][] = [
      [{ exit: 0, timedOut: false }],
      [{ exit: 1, timedOut: false }],
      [{ exit: null, timedOut: true }],
      ["unreachable"],
    ];
    for (const [i, first] of answers.entries()) {
      const s = seam([...first, { exit: 0, timedOut: false }]);
      const w = world({ runCheck: s.runCheck });
      const a = w.need(null, { check: "test -f /x" });
      const b = w.need(null, { check: "test -f /y", card: "B-1" });
      await w.pass();
      const met = events(w);
      expect(s.calls.map((c) => c.command)).toEqual(["test -f /x", "test -f /y"]);
      if (i === 0)
        expect(met.map((e) => [e.data.need, e.data.by])).toEqual([
          [a, "devd"],
          [b, "devd"],
        ]);
      else expect(met.map((e) => [e.data.need, e.data.by])).toEqual([[b, "devd"]]);
      expect(w.store.eventsOfKind("tick.error")).toEqual([]);
    }
  });

  test("a failing check holds the Engineer; it resumes once, after the pass where the check passes", async () => {
    const s = seam([
      { exit: 1, timedOut: false },
      { exit: 0, timedOut: false },
    ]);
    const w = world({ runCheck: s.runCheck });
    w.need(null, { check: "test -f /x" });
    await w.pass();
    expect(w.runner.stops).toEqual([SID]);
    expect(w.runner.resumes).toEqual([]);
    await w.pass();
    expect(w.runner.resumes).toEqual([SID]);
    await w.pass();
    expect(w.runner.resumes).toEqual([SID]);
    expect(unmetOwnerNeeds(w.store)).toEqual([]);
  });

  test("runs the check on the machine of the need", async () => {
    const s = seam([{ exit: 0, timedOut: false }]);
    const w = world({ runCheck: s.runCheck });
    w.need(null, { check: "true", machine: "w1" });
    await w.pass();
    expect(s.calls).toEqual([{ machine: "w1", command: "true" }]);
  });
});
