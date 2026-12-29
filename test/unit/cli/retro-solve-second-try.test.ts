import { describe, expect, test } from "bun:test";
import { runPeriod, type SolveSeams } from "../../../src/cli/retro-solve.ts";
import { PERIOD, world } from "../../helpers/retro-solve-world.ts";

/** A result of the solver with the condition and the change only. */
const PLAIN = { condition: "the gate reruns the suite", change: "run the affected tests only" };

const card = (w: ReturnType<typeof world>) => {
  const made = w.writes()[0];
  if (made?.op !== "createCard") throw new Error("no card was made");
  return made.description;
};

describe("a result with the condition and the change only", () => {
  test("files one card with the measured loss and no target, and approves the finding with it", async () => {
    const w = world();
    const id = w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    w.answers.solve = () => PLAIN;
    expect((await runPeriod(w.seams, PERIOD, w.claim())).state).toBe("done");
    expect(w.writes()).toHaveLength(1);
    const text = card(w);
    expect(text).toContain("6.0 idle slot-hours");
    expect(text).toContain("at or below half in the 7 days after the fix lands");
    expect(text).not.toMatch(/Target|Metric|Direction|owner approves/);
    const gap = w.store.listGaps().find((g) => g.id === id);
    expect(gap?.state).toBe("approved");
    const key = w.store.eventsOfKind("retro.solve-created")[0]?.data.card;
    const changes = w.store.gapChanges(id);
    expect(changes.some((c) => c.change === "answer" && c.detail.answer === "approve")).toBe(true);
    expect(changes.findLast((c) => c.change === "fix-card")?.detail.card).toBe(key);
  });
});

describe("one second try", () => {
  test("FAIL then PASS files one card, and the second solver input holds the review text", async () => {
    const w = world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    const inputs: (string | undefined)[] = [];
    const solve: SolveSeams["solve"] = async (i) => {
      inputs.push(i.review);
      return { ok: true, value: PLAIN };
    };
    const review: SolveSeams["review"] = async () => ({
      ok: true,
      value: {
        verdict: inputs.length === 1 ? "FAIL" : "PASS",
        findings: "the change misses the rebase path",
      },
    });
    const seams = { ...w.seams, solve, review };
    await runPeriod(seams, PERIOD, w.claim());
    expect(inputs).toEqual([undefined, "the change misses the rebase path"]);
    expect(w.writes()).toHaveLength(1);
  });

  test("FAIL twice files none, with 2 solver and 2 review calls, also after a restart", async () => {
    const w = world();
    const id = w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    let solves = 0;
    let reviews = 0;
    let die = true;
    const solve: SolveSeams["solve"] = async () => {
      if (solves === 1 && die) throw new Error("child died");
      solves += 1;
      return { ok: true, value: PLAIN };
    };
    const review: SolveSeams["review"] = async () => {
      reviews += 1;
      return { ok: true, value: { verdict: "FAIL", findings: "no" } };
    };
    const seams = { ...w.seams, solve, review };
    await expect(runPeriod(seams, PERIOD, w.claim())).rejects.toThrow("child died");
    expect([solves, reviews]).toEqual([1, 1]);
    die = false;
    const out = await runPeriod(seams, PERIOD, w.claim());
    expect(out).toEqual({ state: "done", how: "no accepted finding" });
    expect([solves, reviews]).toEqual([2, 2]);
    expect(w.writes()).toHaveLength(0);
    expect(w.store.listGaps().find((g) => g.id === id)?.state).toBe("open");
    const rounds = w.store.eventsOfKind("retro.solve-review").map((e) => e.data.round);
    expect(rounds).toEqual([1, 2]);
  });

  test("a declined finding makes no call", async () => {
    const w = world();
    const id = w.finding("slow-gate", { idle_slot_hours: 6 });
    const gap = w.store.listGaps().find((g) => g.id === id);
    if (gap === undefined) throw new Error("no gap");
    w.store.saveGap({ ...gap, state: "declined" });
    w.queue();
    const out = await runPeriod(w.seams, PERIOD, w.claim());
    expect(out).toEqual({ state: "done", how: "no finding" });
    expect(w.calls).toEqual({ solve: 0, review: 0 });
    expect(w.writes()).toHaveLength(0);
  });

  test("a reserved filing of a finding declined since makes no card", async () => {
    const w = world();
    const id = w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    const claim = w.claim();
    const key = `retro-solve:${PERIOD}:${id}:1`;
    const match = { period: PERIOD, finding: id, round: 1 };
    w.store.appendEvent("retro.solve-result", { ...match, ok: true, result: PLAIN });
    w.store.appendEvent("retro.solve-review", { ...match, verdict: "PASS", findings: "ok" });
    w.store.appendEvent("retro.solve-filing", {
      period: PERIOD,
      key,
      finding: id,
      day: "2026-12-10",
    });
    const gap = w.store.listGaps().find((g) => g.id === id);
    if (gap === undefined) throw new Error("no gap");
    w.store.saveGap({ ...gap, state: "declined" });
    const out = await runPeriod(w.seams, PERIOD, claim);
    expect(out).toEqual({ state: "done", how: "the finding is not open" });
    expect(w.writes()).toHaveLength(0);
    expect(w.store.listGaps().find((g) => g.id === id)?.state).toBe("declined");
  });
});
