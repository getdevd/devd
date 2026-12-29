/** The slow loop of the retro: daily measures and problems, the solver, the review gate and the card. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import {
  type RetroDeps,
  retroGateStep,
  retroPass,
  retroSolverStep,
  retroStep,
} from "../../../src/tick/retro.ts";
import type { RetroReview, RetroReviewInput } from "../../../src/tick/retro-types.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 2026-12-10 10:00 UTC: after the retro hour, outside the quiet hours. */
const T0 = Date.UTC(2026, 11, 10, 10);

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-prog", name: "In Progress", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];

function configOf(extra: { fix_project?: string; model?: boolean } = {}): Config {
  return Config.parse({
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "KEY",
        states: {
          ready: "Todo",
          in_progress: "In Progress",
          in_review: "In Progress",
          done: "Done",
        },
      },
    },
    projects: { p: { repo: "/r/o/p", connection: "c" } },
    em: { timezone: "UTC", quiet_start: "01:00", quiet_end: "02:00" },
    retro: {
      enabled: true,
      hour: 9,
      ...(extra.fix_project ? { fix_project: extra.fix_project } : {}),
    },
    ...(extra.model === false ? {} : { models: { retro: "claude-opus-5-5" } }),
  });
}

type World = ReturnType<typeof world>;

function world(config: Config = configOf({ fix_project: "p" })) {
  const home = tempDir();
  const clock = new FakeClock(T0);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const spawns: string[][] = [];
  const failures: string[] = [];
  const reviews: RetroReviewInput[] = [];
  const answers: RetroReview[] = [];
  let spawnExit = 0;
  const ctx: RetroDeps = {
    config,
    store,
    env: { HOME: home, DEVD_HOME: home, KEY: "k" },
    spawn: async (argv) => {
      spawns.push([...argv]);
      if (spawnExit === 0 && argv[1] === "retro") {
        const period = argv[3] ?? "";
        store.insertSession({
          session_id: `s-${period}`,
          name: `retro:${period}`,
          role: "retro",
          card_id: null,
          project: null,
          machine: "hq",
          runtime: "fake",
          handle: "retro",
          cwd: "/w",
          status: "running",
          started_at: clock.now(),
          secret_hash: hashSessionSecret("s"),
        });
      }
      return { exitCode: spawnExit, stdout: "", stderr: spawnExit === 0 ? "" : "refused" };
    },
    stop: async () => null,
    fail: (f) => failures.push(f),
    filing: {
      review: async (input) => {
        reviews.push(input);
        return answers.shift() ?? { ok: false, reason: "no answer queued" };
      },
      tracker: factory,
      clock,
    },
  };
  /** Moves the clock to `t` and runs a full retro pass. */
  const passAt = async (t: number) => {
    clock.advance(t - clock.now());
    await retroPass(ctx, t);
  };
  return {
    store,
    clock,
    fake,
    ctx,
    spawns,
    failures,
    reviews,
    answers,
    failSpawns: (on: boolean) => {
      spawnExit = on ? 1 : 0;
    },
    passAt,
  };
}

/** Twenty TL turn starts with the cause none in the 24 hours before `at`: a breach of `none_turns`. */
function seedNoneTurns(w: World, at: number) {
  if (w.store.getSession("s-tl") === null)
    w.store.insertSession({
      session_id: "s-tl",
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "tl",
      cwd: "/w",
      status: "running",
      started_at: at - DAY,
      secret_hash: hashSessionSecret("s"),
    });
  const back = w.clock.now();
  for (let i = 0; i < 20; i++) {
    w.clock.advance(at - (20 - i) * 60_000 - w.clock.now());
    w.store.recordTlWake("s-tl", [], `d-${at}-${i}`);
  }
  w.clock.advance(back - w.clock.now());
}

const problems = (w: World) => w.store.eventsOfKind("retro.problem");

/** A stored problem with a proposal, as the solver leaves it. */
function problemWithProposal(w: World, type: "tactical" | "structural" = "tactical") {
  const id = w.store.appendEvent("retro.problem", {
    period: "2026-12-10",
    measure: "none_turns",
    name: "turn starts of standing sessions with the cause none",
    value: 30,
    threshold: 10,
    direction: "upper",
    end: new Date(T0).toISOString(),
    evidence: ["tl:p"],
  });
  w.store.appendEvent("retro.proposal", {
    problem: id,
    type,
    text: "Wake a TL only for a stored message\n\n## Goal\nSkip the empty wake.",
    by: "retro:2026-12-10-p1",
  });
  return id;
}

type Reviewed = Extract<RetroReview, { ok: true }>;
const pass = (reason = "the cause is the empty wake; the change skips it"): Reviewed => ({
  ok: true,
  verdict: "PASS",
  answer: "cause",
  reason,
  findings: "",
  existing_card: null,
});
const fail = (
  answer: "cause" | "symptom" | null,
  reason: string,
  findings = "fix it",
): RetroReview => ({
  ok: true,
  verdict: "FAIL",
  answer,
  reason,
  findings,
  existing_card: null,
});

describe("the daily measures and problems", () => {
  test("measures are written once a day with no model, and a breach makes one problem", async () => {
    const w = world(configOf({ fix_project: "p", model: false }));
    seedNoneTurns(w, T0);
    await retroStep(w.ctx, T0);
    await retroStep(w.ctx, T0 + HOUR);
    expect(w.store.eventsOfKind("retro.measures")).toHaveLength(1);
    expect(problems(w)).toHaveLength(1);
    expect(problems(w)[0]?.data).toMatchObject({
      measure: "none_turns",
      value: 100,
      threshold: 10,
    });
  });

  test("a measure at 20 or fewer items is not judged and makes no problem", async () => {
    const w = world();
    await retroStep(w.ctx, T0);
    expect(w.store.eventsOfKind("retro.measures")).toHaveLength(1);
    expect(problems(w)).toHaveLength(0);
  });

  test("measures wait for the configured hour", async () => {
    const w = world();
    await retroStep(w.ctx, Date.UTC(2026, 11, 10, 8));
    expect(w.store.eventsOfKind("retro.measures")).toHaveLength(0);
  });

  test("a problem that is still open gets a problem-seen, not a second problem", async () => {
    const w = world();
    seedNoneTurns(w, T0);
    await retroStep(w.ctx, T0);
    w.clock.advance(DAY);
    seedNoneTurns(w, T0 + DAY);
    await retroStep(w.ctx, T0 + DAY);
    expect(w.store.eventsOfKind("retro.measures")).toHaveLength(2);
    expect(problems(w)).toHaveLength(1);
    expect(w.store.eventsOfKind("retro.problem-seen")).toHaveLength(1);
  });

  test("a problem with no card is open for 7 days, then the next breach is a new problem", async () => {
    const w = world();
    seedNoneTurns(w, T0);
    await retroStep(w.ctx, T0);
    w.clock.advance(8 * DAY);
    seedNoneTurns(w, T0 + 8 * DAY);
    await retroStep(w.ctx, T0 + 8 * DAY);
    expect(problems(w)).toHaveLength(2);
  });
});

describe("the solver", () => {
  test("3 solvers start a day, one at a time, the oldest problem first", async () => {
    const w = world();
    for (let i = 0; i < 4; i++)
      w.store.appendEvent("retro.problem", { measure: `m${i}`, end: new Date(T0).toISOString() });
    await retroSolverStep(w.ctx, T0);
    await retroSolverStep(w.ctx, T0 + 1);
    expect(w.spawns).toHaveLength(1);
    expect(w.spawns[0]?.[2]).toBe("--period");
    for (const n of [1, 2, 3]) {
      for (const r of w.store.runningSessions()) w.store.recordSessionExit(r.session_id, null);
      await retroSolverStep(w.ctx, T0 + n * 60_000);
    }
    expect(w.spawns).toHaveLength(3);
    expect(w.store.eventsOfKind("retro.solver-start").map((e) => e.data.problem)).toEqual(
      problems(w)
        .slice(0, 3)
        .map((p) => p.id),
    );
  });

  test("a failed start is recorded and tried again, 3 times a day", async () => {
    const w = world();
    w.store.appendEvent("retro.problem", { measure: "m", end: new Date(T0).toISOString() });
    w.failSpawns(true);
    for (let n = 0; n < 5; n++) await retroSolverStep(w.ctx, T0 + n * 60_000);
    expect(w.spawns).toHaveLength(3);
    expect(w.store.eventsOfKind("retro.start-failed").map((e) => e.data.attempt)).toEqual([
      1, 2, 3,
    ]);
    expect(w.store.eventsOfKind("retro.solver-start")).toHaveLength(0);
    w.failSpawns(false);
    w.clock.advance(DAY);
    await retroSolverStep(w.ctx, T0 + DAY);
    expect(w.store.eventsOfKind("retro.solver-start")).toHaveLength(1);
  });

  test("no solver starts without the retro model or in quiet hours", async () => {
    const none = world(configOf({ fix_project: "p", model: false }));
    none.store.appendEvent("retro.problem", { measure: "m", end: new Date(T0).toISOString() });
    await retroSolverStep(none.ctx, T0);
    expect(none.spawns).toHaveLength(0);
    const quiet = world();
    quiet.store.appendEvent("retro.problem", { measure: "m", end: new Date(T0).toISOString() });
    await retroSolverStep(quiet.ctx, Date.UTC(2026, 11, 10, 1, 30));
    expect(quiet.spawns).toHaveLength(0);
  });
});

describe("the review gate and the card", () => {
  test("a tactical fix that passes is filed once in Todo", async () => {
    const w = world();
    const id = problemWithProposal(w);
    w.answers.push(pass());
    await retroGateStep(w.ctx, T0);
    await retroGateStep(w.ctx, T0);
    const card = w.store.eventsOfKind("retro.card").at(-1);
    expect(card?.data).toMatchObject({ problem: id, state: "filed", type: "tactical" });
    expect(w.fake.cards.size).toBe(1);
    expect([...w.fake.cards.values()][0]?.state.name).toBe("Todo");
    expect(w.store.eventsOfKind("retro.card")).toHaveLength(1);
    expect(w.reviews[0]?.question).toContain("cause");
    expect(
      w.store.messagesOf(["em"]).filter((m) => m.message_kind === "retro-start-ask"),
    ).toHaveLength(0);
  });

  test("a structural fix is filed in Backlog with one ask to the EM", async () => {
    const w = world();
    problemWithProposal(w, "structural");
    w.answers.push(pass());
    await retroGateStep(w.ctx, T0);
    await retroGateStep(w.ctx, T0);
    expect([...w.fake.cards.values()][0]?.state.name).toBe("Backlog");
    const asks = w.store.messagesOf(["em"]).filter((m) => m.message_kind === "retro-start-ask");
    expect(asks).toHaveLength(1);
    expect(asks[0]?.text).toContain("Start this card?");
  });

  test("an answer of symptom, or no reason, fails the round", async () => {
    const w = world();
    problemWithProposal(w);
    w.answers.push({ ...pass(), answer: "symptom" });
    await retroGateStep(w.ctx, T0);
    expect(w.store.eventsOfKind("retro.review")[0]?.data.verdict).toBe("FAIL");
    expect(w.fake.cards.size).toBe(0);
    const v = world();
    problemWithProposal(v);
    v.answers.push(pass("  "));
    await retroGateStep(v.ctx, T0);
    expect(v.store.eventsOfKind("retro.review")[0]?.data.verdict).toBe("FAIL");
  });

  test("a failed round goes back to the solver, which starts again with the findings", async () => {
    const w = world();
    problemWithProposal(w);
    w.store.appendEvent("retro.solver-start", {
      problem: w.store.eventsOfKind("retro.problem")[0]?.id ?? 0,
      session: "retro:2026-12-10-p1",
      file: "/f.json",
      date: "2026-12-10",
      round: 1,
    });
    w.answers.push(fail("symptom", "only the symptom", "name the cause"));
    await retroGateStep(w.ctx, T0);
    await retroGateStep(w.ctx, T0);
    expect(w.spawns).toHaveLength(1);
    expect(w.spawns[0]?.join(" ")).toContain("name the cause");
    expect(w.store.eventsOfKind("retro.solver-start").at(-1)?.data.round).toBe(2);
  });

  test("three rounds with no PASS close the problem as no-fix with one message", async () => {
    const w = world();
    const id = problemWithProposal(w);
    for (let round = 1; round <= 3; round++) {
      w.answers.push(fail("symptom", "no", `finding ${round}`));
      if (round > 1)
        w.store.appendEvent("retro.proposal", {
          problem: id,
          type: "tactical",
          text: `T${round}\n\nbody`,
          by: "x",
        });
      await retroGateStep(w.ctx, T0);
      await retroGateStep(w.ctx, T0);
    }
    expect(w.store.eventsOfKind("retro.review")).toHaveLength(3);
    expect(w.store.eventsOfKind("retro.card").at(-1)?.data).toMatchObject({
      problem: id,
      state: "no-fix",
    });
    await retroGateStep(w.ctx, T0);
    expect(
      w.store.messagesOf(["em"]).filter((m) => m.message_kind === "retro-no-fix"),
    ).toHaveLength(1);
    expect(w.fake.cards.size).toBe(0);
  });

  test("with retro.fix_project unset the problem is no-project and the EM gets one message", async () => {
    const w = world(configOf());
    const id = problemWithProposal(w);
    w.answers.push(pass());
    await retroGateStep(w.ctx, T0);
    await retroGateStep(w.ctx, T0);
    expect(w.store.eventsOfKind("retro.card").at(-1)?.data).toMatchObject({
      problem: id,
      state: "no-project",
    });
    const msgs = w.store.messagesOf(["em"]).filter((m) => m.message_kind === "retro-no-project");
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.text).toContain("retro.fix_project");
    expect(w.fake.cards.size).toBe(0);
  });

  test("a PASS that names an open card files nothing; a Canceled card is not open", async () => {
    const w = world();
    w.fake.put("A-7", "Todo", "Old fix", "body");
    const id = problemWithProposal(w);
    w.answers.push({ ...pass(), existing_card: "A-7" });
    await retroGateStep(w.ctx, T0);
    await retroGateStep(w.ctx, T0);
    expect(w.store.eventsOfKind("retro.card").at(-1)?.data).toMatchObject({
      problem: id,
      state: "has-card",
      card: "A-7",
    });
    expect(w.fake.cards.size).toBe(1);

    const c = world();
    c.fake.put("A-8", "Canceled", "Old fix", "body");
    problemWithProposal(c);
    c.answers.push({ ...pass(), existing_card: "A-8" });
    await retroGateStep(c.ctx, T0);
    await retroGateStep(c.ctx, T0);
    expect(c.fake.cards.size).toBe(2);
    expect(c.store.eventsOfKind("retro.card").at(-1)?.data.state).toBe("filed");
  });

  test("a closed card reopens the problem; an open card keeps it closed", async () => {
    const w = world();
    seedNoneTurns(w, T0);
    await w.passAt(T0);
    const id = problems(w)[0]?.id ?? 0;
    w.store.appendEvent("retro.proposal", {
      problem: id,
      type: "tactical",
      text: "Fix\n\nbody",
      by: "x",
    });
    w.answers.push(pass());
    await retroGateStep(w.ctx, T0);
    const card = String(w.store.eventsOfKind("retro.card").at(-1)?.data.card);
    w.clock.advance(DAY);
    seedNoneTurns(w, T0 + DAY);
    await retroStep(w.ctx, T0 + DAY);
    expect(problems(w)).toHaveLength(1);
    const done = w.fake.cards.get(card);
    if (done) w.fake.cards.set(card, { ...done, state: STATES[3] ?? done.state });
    w.clock.advance(DAY);
    seedNoneTurns(w, T0 + 2 * DAY);
    await retroStep(w.ctx, T0 + 2 * DAY);
    expect(problems(w)).toHaveLength(2);
  });
});

describe("review findings", () => {
  test("a restart after a failed round passes the checks of a first start", async () => {
    const w = world();
    const id = problemWithProposal(w);
    w.store.appendEvent("retro.solver-start", {
      problem: id,
      session: "retro:2026-12-10-p1",
      file: "/f.json",
      date: "2026-12-10",
      round: 1,
    });
    // Another solver runs: no restart.
    w.store.insertSession({
      session_id: "s-other",
      name: "retro:2026-12-10-p99",
      role: "retro",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "x",
      cwd: "/w",
      status: "running",
      started_at: T0,
      secret_hash: hashSessionSecret("s"),
    });
    w.answers.push(fail("symptom", "no"));
    await retroGateStep(w.ctx, T0);
    await retroGateStep(w.ctx, T0);
    expect(w.spawns).toHaveLength(0);
    // The other solver ends, but it is quiet hours: still no restart.
    w.store.recordSessionExit("s-other", null);
    await retroGateStep(w.ctx, Date.UTC(2026, 11, 10, 1, 30));
    expect(w.spawns).toHaveLength(0);
    // Out of quiet hours the same failed round is restarted, once.
    await retroGateStep(w.ctx, T0);
    expect(w.spawns).toHaveLength(1);
  });

  test("a card that is not placed keeps the problem open and is placed on the next pass", async () => {
    const w = world();
    const id = problemWithProposal(w, "structural");
    w.answers.push(pass());
    w.fake.failOps.add("setState");
    await retroGateStep(w.ctx, T0);
    await retroGateStep(w.ctx, T0);
    expect(w.store.eventsOfKind("retro.card")).toHaveLength(0);
    expect(w.fake.cards.size).toBe(1);
    w.fake.failOps.delete("setState");
    await retroGateStep(w.ctx, T0);
    expect(w.fake.cards.size).toBe(1);
    expect([...w.fake.cards.values()][0]?.state.name).toBe("Backlog");
    expect(w.store.eventsOfKind("retro.card").map((e) => e.data.problem)).toEqual([id]);
  });
});
