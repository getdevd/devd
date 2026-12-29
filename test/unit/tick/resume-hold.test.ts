/** Each return of the resume step for a cleared stop writes one named hold; nothing else changes. */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionError } from "../../../src/sessions/runner.ts";
import { TickDeferred } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The base has no export of `resumeStep`: a load of the name must not fail the whole file there.
const { produceRules, resumeStep } = await import("../../../src/tick/rules.ts");

const ID = "00000000-0000-4000-8000-0000000000e1";
const V1 = "00000000-0000-4000-8000-0000000000c1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const FIXTURE = join(import.meta.dir, "fixtures", "resume-hold-base.json");
const REASONS = [
  "stale-crash",
  "project-stopped",
  "auto-resume-off",
  "parked",
  "not-listed",
  "no-slot",
  "resume-backoff",
  "launch-settings",
  "prepare-refused",
  "resume-refused",
  "condition-no-longer-holds",
  "newer-stop",
  "read-budget-ended",
];

class Flaky extends StubRunner {
  fail = false;
  override async resume(s: Parameters<StubRunner["resume"]>[0]) {
    if (this.fail) return err<SessionError>({ kind: "resume-failed", detail: "boom" });
    return super.resume(s);
  }
}

type Hooks = {
  afterWake?: (() => void) | undefined;
  shown: string;
  refresh?: (() => Promise<string | null>) | undefined;
};

/** One stopped Engineer of card A-1 whose runner and gates the case sets. */
function world(opts: { cwd?: string; codex?: boolean; verifier?: boolean } = {}) {
  const dir = tempDir("devd-hold-");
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
  writeFileSync(
    configPath,
    JSON.stringify({
      projects: { p: { repo } },
      ...(opts.codex ? { sessions: { engineer: { denied_tools: ["X"] } } } : {}),
    }),
  );
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new Flaky();
  const runner_: "codex" = "codex";
  const hooks: Hooks = { shown: "no commit here" };
  insertOpen(store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: opts.cwd ?? dir,
    status: "running",
    started_at: 1_000,
    ...(opts.codex ? { launch_runner: runner_ } : {}),
    ...(opts.verifier ? { verifier: true } : {}),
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
    ...(opts.codex ? { config: loaded.value } : {}),
    refreshCard: async () => (hooks.refresh === undefined ? null : hooks.refresh()),
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => {
      const done = await body();
      hooks.afterWake?.();
      return done;
    },
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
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
      httpGet: async () => ({ status: 200, body: hooks.shown }),
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async (minutes = 1) => {
    clock.advance(minutes * MIN);
    const at = clock.now();
    await produceRules("p", ctx);
    return at;
  };
  const kinds = (kind: string) => store.eventsOfKind(kind);
  return { store, clock, runner, ctx, pass, kinds, hooks, dir, config: loaded.value };
}

type World = ReturnType<typeof world>;

/** Stops the Engineer on a condition and returns the stop id. */
async function stopOn(w: World, until: string) {
  w.store.setWait(ID, "waiting for the thing", null, until);
  await w.pass();
  // A verifier writes a second stop when it exits: the newest one counts.
  const stop = w.kinds("tick.wait-stop").at(-1);
  if (stop === undefined) throw new Error("no stop written");
  return stop.id;
}

function ask(w: World): number {
  return w.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ID,
    to: "tl:p",
    text: "which way?",
  });
}

function answer(w: World, id: number) {
  w.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: ID,
    text: "left",
    reply_to: id,
  });
}

const park = (w: World) =>
  w.store.appendEvent("card.parked", {
    card: "A-1",
    project: "p",
    reason: "operator",
    by: "owner",
    until: null,
  });

type Case = {
  reason: string;
  /** Minutes between passes. */
  step?: number;
  opts?: Parameters<typeof world>[0];
  until?: (w: World) => string;
  /** Makes the gate hold. Runs after the stop exists and before the condition holds. */
  gate: (w: World) => void;
  lift: (w: World) => void;
  /** The condition holds. */
  clear?: (w: World, ref: string) => void;
  /** Passes run by the case, when it is not the three passes of the tick. */
  run?: (w: World, stop: number) => Promise<number>;
};

const cases: Case[] = [
  {
    reason: "stale-crash",
    gate: () => {},
    lift: () => {},
    // A crash resume of a session that the store no longer shows as gone.
    run: async (w, stop) => {
      expect(typeof resumeStep).toBe("function");
      w.store.appendEvent("tick.stop-cleared", {
        stop,
        session: ID,
        card: "A-1",
        rule: "waiting",
        source: "reply",
        since: 1,
        evidence: "x",
      });
      w.store.markSessionResumed(ID);
      const session = w.store.getSession(ID);
      if (session === null) throw new Error("no session");
      let first = 0;
      for (let i = 0; i < 3; i++) {
        w.clock.advance(MIN);
        first ||= w.clock.now();
        await resumeStep(w.ctx, "p", { session, card: "A-1", key: "crash:1" }, "m", "crash");
      }
      return first;
    },
  },
  {
    reason: "project-stopped",
    gate: (w) => {
      w.store.insertSession({
        session_id: TL,
        name: "tl:p",
        role: "tl",
        card_id: null,
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: TL,
        cwd: w.dir,
        status: "running",
        started_at: 1,
      });
      w.store.recordSessionExit(TL, "stop");
    },
    lift: (w) => w.store.markSessionResumed(TL),
  },
  {
    reason: "auto-resume-off",
    opts: { cwd: "/nonexistent/devd-hold-cwd" },
    gate: (w) => w.store.appendEvent("resume.gave-up", { session: ID, reason: "worktree missing" }),
    lift: (w) => w.store.appendEvent("resume.reset", { session: ID }),
  },
  {
    reason: "parked",
    gate: park,
    lift: (w) => w.store.appendEvent("card.unparked", { card: "A-1", project: "p", by: "owner" }),
  },
  {
    reason: "not-listed",
    gate: (w) => {
      const project = w.ctx.config.projects?.p;
      if (project) project.issue_allowlist = ["Z-9"];
    },
    lift: (w) => {
      delete w.ctx.config.projects?.p?.issue_allowlist;
    },
  },
  {
    reason: "no-slot",
    opts: { verifier: true },
    gate: (w) => {
      w.ctx.config.hq_verifier_slots = 1;
      insertOpen(w.store, {
        session_id: V1,
        name: "eng:B-1",
        role: "engineer",
        card_id: "B-1",
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: V1,
        cwd: w.dir,
        status: "running",
        started_at: 2_000,
        verifier: true,
      });
      w.runner.status_.set(V1, "running");
    },
    lift: (w) => w.store.recordSessionExit(V1, null),
  },
  {
    reason: "resume-backoff",
    gate: (w) => {
      for (let i = 0; i < 2; i++) w.store.recordResumeRefusal(ID, "an earlier refusal");
    },
    lift: (w) => w.store.clearResumeBackoff(ID),
    // Two refusals back off 120 s; the cap holds from the third.
    step: 0.5,
  },
  {
    reason: "launch-settings",
    opts: { codex: true },
    gate: () => {},
    lift: (w) => {
      const sessions = w.ctx.life.config?.sessions;
      if (sessions?.engineer) delete sessions.engineer.denied_tools;
    },
  },
  {
    reason: "prepare-refused",
    // The tracker read inside the resume finds the card landed and in review: admission refuses it.
    gate: (w) => {
      w.hooks.refresh = async () => {
        w.store.recordLanding(CardId.parse("A-1"), COMMIT);
        w.store.upsertTrackerCard({
          connection: "c",
          linear_id: LinearId.parse("A-1"),
          title: "t",
          state_id: "s",
          state_name: "In Review",
          url: "u",
          refreshed_at: 2,
        });
        return null;
      };
    },
    lift: () => {},
    // One pass: a later pass reads the card as landed and holds it for that reason instead.
    run: async (w) => {
      return w.pass(1);
    },
  },
  {
    reason: "resume-refused",
    step: 10,
    gate: (w) => {
      w.runner.fail = true;
    },
    lift: (w) => {
      w.runner.fail = false;
    },
  },
  {
    reason: "condition-no-longer-holds",
    until: () => `deploy:p@${COMMIT}`,
    clear: (w) => {
      w.hooks.shown = COMMIT;
    },
    gate: (w) => {
      w.hooks.afterWake = () => {
        w.hooks.shown = "another commit";
      };
    },
    lift: (w) => {
      w.hooks.afterWake = undefined;
      w.hooks.shown = COMMIT;
    },
  },
  {
    reason: "newer-stop",
    gate: (w) => {
      w.hooks.afterWake = () => {
        w.hooks.afterWake = undefined;
        w.store.appendEvent("tick.wait-stop", {
          session: ID,
          card: "A-1",
          project: "p",
          until: null,
          reason: "later",
          started: 1,
          rule: "waiting",
          condition: { kind: "reply", ref: "999" },
        });
      };
    },
    lift: () => {},
  },
  {
    reason: "read-budget-ended",
    gate: (w) => {
      w.hooks.refresh = async () => {
        throw new TickDeferred("read budget ended");
      };
    },
    lift: (w) => {
      w.hooks.refresh = undefined;
    },
  },
];

const KINDS = [
  "tick.wait-stop",
  "tick.stop-cleared",
  "tick.wait-resume",
  "tick.error",
  "tick.deferral",
  "session.resume",
  "session.resume-refused",
  "session.resume-held",
  "session.exit",
  "resume.gave-up",
  "resume.worktree-missing",
  "card.parked",
  "card.done",
  "card.unparked",
  "owner_need.met",
];

/** The installed version belongs to the copy, not to the behaviour: a fixed word stands in. */
function fixedVersion(data: unknown): unknown {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return data;
  return Object.fromEntries(
    Object.entries(data).map(([k, v]) => [k, k === "version" ? "VERSION" : v]),
  );
}

/** What a run did besides the holds: events, runner calls, stored refusal and blockers. */
function snapshot(w: World, keepCleared: boolean) {
  const events = w.store
    .eventsOfKind(...KINDS)
    .filter((e) => e.kind !== "tick.resume-held" && (keepCleared || e.kind !== "tick.stop-cleared"))
    .map((e) => ({ kind: e.kind, data: fixedVersion(e.data) }));
  return {
    events,
    resumes: w.runner.resumes,
    stops: w.runner.stops,
    backoff: w.store.resumeBackoff(ID),
    blockers: w.store.listBlockers({ all: true }).map((b) => b.cause),
  };
}

/** Builds a satisfied stop with the gate of the case and runs the passes. */
async function build(c: Case) {
  const w = world(c.opts);
  const id = ask(w);
  const until = c.until?.(w) ?? `reply:${id}`;
  const stop = await stopOn(w, until);
  c.gate(w);
  (c.clear ?? ((x) => answer(x, id)))(w, until.split(":")[1] ?? "");
  // The first pass writes the stop-cleared; the gate holds each pass.
  const first = c.run ? await c.run(w, stop) : await w.pass(c.step ?? 1);
  if (!c.run) {
    await w.pass(c.step ?? 1);
    await w.pass(c.step ?? 1);
  }
  return { w, stop, first, id };
}

const recorded = existsSync(FIXTURE)
  ? z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(FIXTURE, "utf8")))
  : {};
const recording: Record<string, unknown> = {};
const D4 = new Set(["parked"]);

describe("a held resume of a cleared stop writes one named hold", () => {
  for (const c of cases)
    test(c.reason, async () => {
      const { w, stop, first } = await build(c);
      const held = w.kinds("tick.resume-held").filter((e) => e.data.stop === stop);
      recording[c.reason] = snapshot(w, !D4.has(c.reason));
      if (process.env.RECORD_RESUME_HOLD === "1") return;
      expect(held).toHaveLength(1);
      expect(held[0]?.data).toMatchObject({ why: c.reason, since: first });
      expect(w.runner.resumes).toEqual([]);
      // Nothing else differs from the same run before this change (D4: the cleared mark of parked/done).
      expect(JSON.parse(JSON.stringify(snapshot(w, !D4.has(c.reason))))).toEqual(
        recorded[c.reason],
      );
    });

  test("the closed list is the list of the cases", () => {
    expect(cases.map((c) => c.reason)).toEqual(REASONS);
  });
});

describe("a lifted gate", () => {
  for (const c of cases.filter(
    (x) => x.run === undefined && !["newer-stop", "parked"].includes(x.reason),
  ))
    test(`${c.reason}: no second record and the same since`, async () => {
      const { w, stop } = await build(c);
      const mine = (e: { data: Record<string, unknown> }) =>
        e.data.stop === stop && e.data.why === c.reason;
      const before = w.kinds("tick.resume-held").filter(mine);
      c.lift(w);
      await w.pass(c.step ?? 1);
      await w.pass(c.step ?? 1);
      // Another gate may hold the stop once this one lifts: that is its own reason and record.
      const after = w.kinds("tick.resume-held").filter(mine);
      expect(after).toHaveLength(1);
      expect(after[0]?.data.since).toBe(before[0]?.data.since);
    });

  test("a second reason on the same stop writes a second record with its own since", async () => {
    const c = cases.find((x) => x.reason === "resume-backoff");
    if (c === undefined) throw new Error("case");
    const { w, stop } = await build(c);
    w.store.clearResumeBackoff(ID);
    const project = w.ctx.config.projects?.p;
    if (project) project.issue_allowlist = ["Z-9"];
    const at = await w.pass();
    const held = w.kinds("tick.resume-held").filter((e) => e.data.stop === stop);
    expect(held.map((e) => e.data.why)).toEqual(["resume-backoff", "not-listed"]);
    expect(held[1]?.data.since).toBe(at);
    expect(held[1]?.data.since).not.toBe(held[0]?.data.since);
  });

  test("a stop that a lifted gate lets resume resumes once and writes no more holds", async () => {
    const c = cases.find((x) => x.reason === "not-listed");
    if (c === undefined) throw new Error("case");
    const { w, stop } = await build(c);
    c.lift(w);
    await w.pass();
    expect(w.runner.resumes).toEqual([ID]);
    expect(w.kinds("tick.resume-held").filter((e) => e.data.stop === stop)).toHaveLength(1);
  });

  test("a stop with no gate writes no hold and resumes once", async () => {
    const w = world();
    const id = ask(w);
    await stopOn(w, `reply:${id}`);
    answer(w, id);
    await w.pass();
    await w.pass();
    expect(w.kinds("tick.resume-held")).toEqual([]);
    expect(w.runner.resumes).toEqual([ID]);
    recording["no-gate"] = snapshot(w, true);
  });

  test("newer-stop: the original session has no resume", async () => {
    const c = cases.find((x) => x.reason === "newer-stop");
    if (c === undefined) throw new Error("case");
    const { w } = await build(c);
    expect(w.runner.resumes).toEqual([]);
    expect(w.kinds("session.resume")).toEqual([]);
  });
});

describe("no hold where there is no resume to hold", () => {
  test("a stop that is not cleared writes no hold", async () => {
    const w = world();
    const id = ask(w);
    await stopOn(w, `reply:${id}`);
    park(w);
    await w.pass();
    await w.pass();
    expect(w.kinds("tick.resume-held")).toEqual([]);
    expect(w.kinds("tick.stop-cleared")).toEqual([]);
  });

  test("a stop that a session.resume already answered writes no hold", async () => {
    const w = world();
    const id = ask(w);
    const stop = await stopOn(w, `reply:${id}`);
    answer(w, id);
    const project = w.ctx.config.projects?.p;
    if (project) project.issue_allowlist = ["Z-9"];
    await w.pass();
    delete w.ctx.config.projects?.p?.issue_allowlist;
    await w.pass();
    expect(w.kinds("session.resume").filter((e) => e.data.stop === stop)).toHaveLength(1);
    const before = w.kinds("tick.resume-held").length;
    await w.pass();
    expect(w.kinds("tick.resume-held")).toHaveLength(before);
  });

  test("a card In Review holds a resume with no cleared stop (D2 keeps this hold)", async () => {
    const w = world();
    w.store.recordSessionExit(ID, null);
    const session = w.store.getSession(ID);
    if (session === null) throw new Error("no session");
    w.store.setCardStage("A-1", w.store.cardStage("A-1"), "in_review", "test");
    await resumeStep(w.ctx, "p", { session, card: "A-1", key: "msg:1" }, "m", "message");
    expect(w.kinds("tick.resume-held").map((e) => e.data.why)).toEqual(["card-holds-session"]);
    expect(w.runner.resumes).toEqual([]);
  });

  test("a resume with no stop (crash) writes no hold", async () => {
    expect(typeof resumeStep).toBe("function");
    const w = world();
    w.store.recordSessionExit(ID, null);
    const session = w.store.getSession(ID);
    if (session === null) throw new Error("no session");
    park(w);
    await resumeStep(w.ctx, "p", { session, card: "A-1", key: "crash:1" }, "m", "crash");
    expect(w.kinds("tick.resume-held")).toEqual([]);
  });
});

describe("the hold of a parked or Done card reads the store only", () => {
  test("parked: one cleared mark and one hold", async () => {
    const each: { reason: string; gate: (x: World) => void }[] = [{ reason: "parked", gate: park }];
    for (const { reason, gate } of each) {
      const w = world();
      const id = ask(w);
      await stopOn(w, `reply:${id}`);
      gate(w);
      answer(w, id);
      await w.pass();
      await w.pass();
      expect(w.kinds("tick.stop-cleared")).toHaveLength(1);
      expect(w.kinds("tick.resume-held").map((e) => e.data.why)).toEqual([reason]);
    }
  });

  test("a dependency condition on a parked card writes no hold and reads no tracker", async () => {
    const w = world();
    await stopOn(w, "dependency:B-2");
    park(w);
    w.store.appendEvent("card.done", { card: "B-2" });
    await w.pass();
    await w.pass();
    // No tracker: a read would have thrown "no tracker" into a tick.error.
    expect(w.kinds("tick.resume-held")).toEqual([]);
    expect(w.kinds("tick.error")).toEqual([]);
  });
});

test("zz record the base fixture", () => {
  if (process.env.RECORD_RESUME_HOLD === "1")
    writeFileSync(FIXTURE, `${JSON.stringify(recording, null, 1)}\n`);
});
