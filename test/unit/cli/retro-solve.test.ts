import { describe, expect, test } from "bun:test";
import { runPeriod } from "../../../src/cli/retro-solve.ts";
import { activeClaim } from "../../../src/poll/retro-solve-claim.ts";
import { GOOD, PERIOD, world } from "../../helpers/retro-solve-world.ts";

describe("the slow loop of one retro period", () => {
  test("a solver result and a reviewer PASS file one Todo card with the number to move", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    const out = await runPeriod(w.seams, PERIOD, w.claim());
    expect(out.state).toBe("done");
    const writes = w.writes();
    expect(writes).toHaveLength(1);
    const made = writes[0];
    if (made?.op !== "createCard") throw new Error("not a creation");
    expect(made.state).toBe("todo");
    for (const text of [
      "cause of slow-gate",
      GOOD.change,
      "6.0 idle slot-hours",
      "at or below half",
    ])
      expect(made.description).toContain(text);
    const card = [...w.tracker.cards.values()][0];
    expect(card?.state.type).toBe("unstarted");
    expect(w.store.eventExists("retro.solve-done", { period: PERIOD })).toBe(true);
  });

  test("a reviewer FAIL files no card and keeps the finding", async () => {
    const w = world();
    const id = w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    w.answers.review = () => "FAIL";
    const out = await runPeriod(w.seams, PERIOD, w.claim());
    expect(out).toEqual({ state: "done", how: "no accepted finding" });
    expect(w.writes()).toHaveLength(0);
    expect(w.store.listGaps().find((g) => g.id === id)?.state).toBe("open");
  });

  test("two accepted findings file one card: the one of larger cost", async () => {
    const w = world();
    w.finding("small", { idle_slot_hours: 6 });
    w.finding("large", { idle_slot_hours: 9 });
    w.queue();
    await runPeriod(w.seams, PERIOD, w.claim());
    const writes = w.writes();
    expect(writes).toHaveLength(1);
    const made = writes[0];
    expect(made?.op === "createCard" && made.description).toContain("cause of large");
    expect(made?.op === "createCard" && made.description).not.toContain("cause of small");
  });

  test("the write log of the tracker holds exactly one creation and nothing else", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    await runPeriod(w.seams, PERIOD, w.claim());
    expect(w.writes().map((c) => c.op)).toEqual(["createCard"]);
  });

  test.each([
    ["no change", { ...GOOD, change: "" }],
    ["an unknown field", { ...GOOD, extra: 1 }],
  ])("a solver result with %s is refused and no card is filed", async (_name, result) => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    w.answers.solve = () => result;
    const out = await runPeriod(w.seams, PERIOD, w.claim());
    expect(out).toEqual({ state: "done", how: "no accepted finding" });
    expect(w.calls.review).toBe(0);
    expect(w.writes()).toHaveLength(0);
    const saved = w.store.eventWhere("retro.solve-result", { period: PERIOD }, "newest");
    expect(saved?.data.ok).toBe(false);
    expect(String(saved?.data.refused)).toContain("refused");
  });
});

describe("recovery of the slow loop", () => {
  test("a child that failed before the model finished leaves nothing; the next run starts again", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    const first = w.claim();
    const failing = {
      ...w.seams,
      solve: async () => {
        throw new Error("child died");
      },
    };
    await expect(runPeriod(failing, PERIOD, first)).rejects.toThrow("child died");
    expect(w.store.eventExists("retro.solve-result", { period: PERIOD })).toBe(false);
    // The dead owner is replaced; the run goes on and files one card.
    const second = w.claim();
    expect(second).not.toBe(first);
    const out = await runPeriod(w.seams, PERIOD, second);
    expect(out.state).toBe("done");
    expect(w.writes()).toHaveLength(1);
  });

  test("a run after a saved PASS reuses the saved results and makes no model call", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    const first = w.claim();
    // The child dies after the PASS is saved and the allowance reserved, before the card.
    w.tracker.failWith = { kind: "request-failed", detail: "down", noCard: true };
    const out = await runPeriod(w.seams, PERIOD, first);
    expect(out.state).toBe("blocked");
    expect(w.calls).toEqual({ solve: 1, review: 1 });
    w.tracker.failWith = null;
    const out2 = await runPeriod(w.seams, PERIOD, w.claim());
    expect(w.calls).toEqual({ solve: 1, review: 1 });
    expect(out2.state).toBe("done");
    expect(w.tracker.cards.size).toBe(1);
  });

  test("a creation that reached the tracker but was not recorded is found, not repeated", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    const first = w.claim();
    // The creation lands, then the response is lost: an error with no `noCard` guarantee.
    const real = w.tracker.createCard.bind(w.tracker);
    w.tracker.createCard = async (input) => {
      await real(input);
      return { ok: false, error: { kind: "request-failed", detail: "lost" } };
    };
    const out = await runPeriod(w.seams, PERIOD, first);
    expect(out.state).toBe("blocked");
    expect(w.tracker.cards.size).toBe(1);
    // A second period may not create while this one is unresolved.
    w.finding("other", { idle_slot_hours: 9 }, "2026-12-11");
    w.queue("2026-12-11");
    const blocked = await runPeriod(w.seams, "2026-12-11", w.claim("2026-12-11"));
    expect(blocked.state).toBe("blocked");
    expect(w.tracker.cards.size).toBe(1);
    // The next run of the first period reads the tracker, records the card and finishes.
    const out2 = await runPeriod(w.seams, PERIOD, w.claim());
    expect(out2.state).toBe("done");
    expect(w.tracker.cards.size).toBe(1);
    expect(w.store.eventsOfKind("retro.solve-created").at(-1)?.data.reconciled).toBe(true);
  });

  test("one card a day across periods", async () => {
    const w = world();
    w.finding("a", { idle_slot_hours: 6 });
    w.queue();
    await runPeriod(w.seams, PERIOD, w.claim());
    w.finding("b", { idle_slot_hours: 9 }, "2026-12-11");
    w.queue("2026-12-11");
    const out = await runPeriod(w.seams, "2026-12-11", w.claim("2026-12-11"));
    expect(out).toEqual({ state: "done", how: "the card of the day is filed" });
    expect(w.tracker.cards.size).toBe(1);
  });

  test("a failed reviewer call leaves the period open and is tried again, three times at most", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    let down = true;
    const seams = {
      ...w.seams,
      review: async (): ReturnType<typeof w.seams.review> =>
        down
          ? { ok: false, reason: "reviewer down" }
          : { ok: true, value: { verdict: "PASS", findings: "ok" } },
    };
    expect((await runPeriod(seams, PERIOD, w.claim())).state).toBe("blocked");
    expect(w.store.eventExists("retro.solve-done", { period: PERIOD })).toBe(false);
    down = false;
    expect((await runPeriod(seams, PERIOD, w.claim())).state).toBe("done");
    expect(w.calls.solve).toBe(1);
    expect(w.writes()).toHaveLength(1);
  });

  test("a reviewer that keeps failing ends the period without a card after three tries", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    const seams = {
      ...w.seams,
      review: async (): ReturnType<typeof w.seams.review> => ({ ok: false, reason: "down" }),
    };
    for (let i = 0; i < 3; i++)
      expect((await runPeriod(seams, PERIOD, w.claim())).state).toBe("blocked");
    expect(await runPeriod(seams, PERIOD, w.claim())).toEqual({
      state: "done",
      how: "no accepted finding",
    });
    expect(w.writes()).toHaveLength(0);
  });

  test("a superseded owner stores nothing", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    const old = w.claim();
    w.store.appendEvent("retro.solve-release", { period: PERIOD, token: old, why: "test" });
    const fresh = w.claim();
    expect(activeClaim(w.store, PERIOD)?.token).toBe(fresh);
    await expect(runPeriod(w.seams, PERIOD, old)).rejects.toThrow("no longer");
    expect(w.store.eventExists("retro.solve-result", { period: PERIOD })).toBe(false);
    expect(w.writes()).toHaveLength(0);
  });

  test("a card renamed after a lost reply is still found by its filing key", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    const real = w.tracker.createCard.bind(w.tracker);
    w.tracker.createCard = async (input) => {
      await real({ ...input, title: "renamed by the owner" });
      return { ok: false, error: { kind: "request-failed", detail: "lost" } };
    };
    expect((await runPeriod(w.seams, PERIOD, w.claim())).state).toBe("blocked");
    const out = await runPeriod(w.seams, PERIOD, w.claim());
    expect(out.state).toBe("done");
    expect(w.tracker.cards.size).toBe(1);
  });

  test("a tracker that cannot be read after an uncertain creation blocks a second creation", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    const real = w.tracker.createCard.bind(w.tracker);
    w.tracker.createCard = async (input) => {
      await real(input);
      return { ok: false, error: { kind: "request-failed", detail: "lost" } };
    };
    await runPeriod(w.seams, PERIOD, w.claim());
    w.tracker.cardsOfProject = async () => ({
      ok: false,
      error: { kind: "request-failed", detail: "down" },
    });
    expect((await runPeriod(w.seams, PERIOD, w.claim())).state).toBe("blocked");
    expect(w.tracker.cards.size).toBe(1);
  });

  test("a finding of larger cost that failed to get a verdict is tried again before a smaller one files", async () => {
    const w = world();
    w.finding("small", { idle_slot_hours: 6 });
    w.finding("large", { idle_slot_hours: 9 });
    w.queue();
    let down = true;
    const seams = {
      ...w.seams,
      solve: async (i: Parameters<typeof w.seams.solve>[0]): ReturnType<typeof w.seams.solve> =>
        down && i.finding.name === "large"
          ? { ok: false, reason: "solver down" }
          : w.seams.solve(i),
    };
    expect((await runPeriod(seams, PERIOD, w.claim())).state).toBe("blocked");
    expect(w.writes()).toHaveLength(0);
    down = false;
    expect((await runPeriod(seams, PERIOD, w.claim())).state).toBe("done");
    const made = w.writes()[0];
    if (made?.op !== "createCard") throw new Error("not a creation");
    expect(made.description).toContain("cause of large");
  });

  test("a reply over the output cap is a refusal that is not tried again", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    let solves = 0;
    const seams = {
      ...w.seams,
      solve: async (): ReturnType<typeof w.seams.solve> => {
        solves += 1;
        return { ok: false, final: true, reason: "the reply used 20000 output tokens" };
      },
    };
    expect(await runPeriod(seams, PERIOD, w.claim())).toEqual({
      state: "done",
      how: "no accepted finding",
    });
    expect(solves).toBe(1);
    expect(w.store.eventsOfKind("retro.solve-error")).toHaveLength(0);
    expect(w.writes()).toHaveLength(0);
  });

  test("a child that dies after the reservation and before the creation is followed by one card under the same key", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    const append = w.store.appendEvent.bind(w.store);
    let dies = true;
    w.store.appendEvent = (kind, data) => {
      if (dies && kind === "retro.solve-create-start") throw new Error("the child died");
      return append(kind, data);
    };
    await expect(runPeriod(w.seams, PERIOD, w.claim())).rejects.toThrow("the child died");
    expect(w.store.eventsOfKind("retro.solve-filing")).toHaveLength(1);
    expect(w.store.eventsOfKind("retro.solve-create-start")).toHaveLength(0);
    dies = false;
    expect((await runPeriod(w.seams, PERIOD, w.claim())).state).toBe("done");
    const filings = w.store.eventsOfKind("retro.solve-filing");
    expect(filings).toHaveLength(1);
    expect(w.store.eventsOfKind("retro.solve-created").at(-1)?.data.key).toBe(filings[0]?.data.key);
    expect(w.tracker.cards.size).toBe(1);
    expect(w.calls).toEqual({ solve: 1, review: 1 });
  });
});

describe("the measure gate of the slow loop", () => {
  const MEASURE = { ...GOOD, change: "change the baseline in src/metrics/top.ts to the p90" };
  const FAULT = "s-slow-gate: the card-day total counts the same turns twice for this card";
  const reviews = (w: ReturnType<typeof world>) => w.store.eventsOfKind("retro.solve-review");

  test("a measure change without a fault line never reaches the reviewer or a card", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 9 });
    w.finding("other", { idle_slot_hours: 6 });
    w.queue();
    w.answers.solve = (name) => (name === "slow-gate" ? MEASURE : GOOD);
    await runPeriod(w.seams, PERIOD, w.claim());
    expect(w.calls.review).toBe(1);
    const gated = reviews(w).filter((e) => e.data.gate === "measure-change");
    expect(gated).toHaveLength(2);
    expect(gated[0]?.data.verdict).toBe("FAIL");
    expect(w.writes().map((c) => c.op)).toEqual(["createCard"]);
    expect(w.tracker.cards.size).toBe(1);
    const made = w.writes()[0];
    expect(made?.op === "createCard" && made.description).toContain("cause of other");
  });

  test("a measure change with a valid fault line is reviewed once, with no gate field", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 9 });
    w.queue();
    w.answers.solve = () => ({ ...MEASURE, measuring_fault: FAULT });
    await runPeriod(w.seams, PERIOD, w.claim());
    expect(w.calls.review).toBe(1);
    expect(reviews(w)).toHaveLength(1);
    expect("gate" in (reviews(w)[0]?.data ?? {})).toBe(false);
    const saved = w.store.eventsOfKind("retro.solve-result")[0];
    expect(saved?.data.result).toMatchObject({ measuring_fault: FAULT });
  });

  test("a result without the field parses, and an earlier review is not judged again", async () => {
    const w = world();
    const id = w.finding("slow-gate", { idle_slot_hours: 9 });
    w.queue();
    w.store.appendEvent("retro.solve-result", {
      period: PERIOD,
      finding: id,
      round: 1,
      ok: true,
      result: MEASURE,
    });
    w.store.appendEvent("retro.solve-review", {
      period: PERIOD,
      finding: id,
      round: 1,
      verdict: "PASS",
      findings: "ok",
    });
    await runPeriod(w.seams, PERIOD, w.claim());
    expect(w.calls.review).toBe(0);
    expect(w.writes().map((c) => c.op)).toEqual(["createCard"]);
  });

  test("the solver schema requires measuring_fault", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 9 });
    w.queue();
    await runPeriod(w.seams, PERIOD, w.claim());
    const saved = w.store.eventsOfKind("retro.solve-result")[0];
    expect(saved?.data.ok).toBe(true);
    const { SOLVER_SCHEMA } = await import("../../../src/cli/retro-solve.ts");
    expect(SOLVER_SCHEMA).toBeDefined();
    expect(SOLVER_SCHEMA.required).toContain("measuring_fault");
    expect(Object.keys(SOLVER_SCHEMA.properties)).toContain("measuring_fault");
  });
});
