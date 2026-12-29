import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { FakeTracker } from "../../helpers/fake-tracker.ts";
import { createCalls, type Gate, gate, newCards, setup } from "../../helpers/followup-file.ts";
import { pollUntil } from "../../helpers/race.ts";

// The longest scenario waits up to six times, then cleans up: 7 x WAIT_MS (7 s), inside the 10 s file budget.
setDefaultTimeout(9_000);

// Real-time deadlines: a stalled run fails inside the scenario, which then opens every gate.
const WAIT_MS = 1_000;

type Result = { code: number; out: string; err: string };
type Run = Promise<Result>;

type Guard = {
  readonly gate: () => Gate;
  readonly run: (p: Run) => Run;
  readonly result: (what: string, p: Run) => Promise<Result>;
  readonly reach: (t: FakeTracker, op: "card" | "createCard", count: number) => Promise<void>;
};

/** Runs a scenario; however it ends, every gate opens and every started command is awaited. */
async function guarded(body: (g: Guard) => Promise<void>): Promise<void> {
  const gates: Gate[] = [];
  const ended = new Map<Run, boolean>();
  const endedCount = () => [...ended.values()].filter(Boolean).length;
  try {
    await body({
      gate: () => {
        const g = gate();
        gates.push(g);
        return g;
      },
      run: (p) => {
        ended.set(p, false);
        const mark = () => ended.set(p, true);
        p.then(mark, mark);
        return p;
      },
      result: async (what, p) => {
        const done = await pollUntil(() => ended.get(p) === true, WAIT_MS);
        expect({ what, done }).toEqual({ what, done: true });
        return p;
      },
      reach: async (t, op, count) => {
        const seen = () => t.calls.filter((c) => c.op === op).length;
        const before = endedCount();
        await pollUntil(() => seen() >= count || endedCount() > before, WAIT_MS);
        expect(seen()).toBeGreaterThanOrEqual(count);
      },
    });
  } finally {
    for (const g of gates) g.open();
    const all = await pollUntil(() => ![...ended.values()].includes(false), WAIT_MS);
    expect({ commandsEnded: all }).toEqual({ commandsEnded: true });
  }
}

describe("devd followup file, concurrent runs", () => {
  test("two runs at once create one card", () =>
    guarded(async (g) => {
      const a = setup();
      a.seed("x");
      const createGate = g.gate();
      const cardGate = g.gate();
      a.one.createGate = createGate.promise;
      a.one.cardGate = cardGate.promise;
      const p1 = g.run(a.file("1"));
      const p2 = g.run(a.file("1"));
      await g.reach(a.one, "card", 2);
      cardGate.open();
      await g.reach(a.one, "createCard", 1);
      const loser = await Promise.race([g.result("loser", p1), g.result("loser", p2)]);
      expect(loser.code).toBe(1);
      expect(loser.err).toContain("is being filed");
      createGate.open();
      const results = await Promise.all([g.result("run 1", p1), g.result("run 2", p2)]);
      expect(results.map((r) => r.code).sort()).toEqual([0, 1]);
      expect(createCalls(a.one)).toBe(1);
      expect(newCards(a.one)).toHaveLength(1);
      expect(a.rows()[0]).toMatchObject({ status: "filed" });
    }));

  test("a run that starts while another files makes no create call", () =>
    guarded(async (g) => {
      const b = setup();
      b.seed("x");
      const gb = g.gate();
      b.one.createGate = gb.promise;
      const first = g.run(b.file("1"));
      await g.reach(b.one, "createCard", 1);
      const second = await g.result("the second run", g.run(b.file("1")));
      expect(second.code).toBe(1);
      expect(second.err).toContain("is being filed");
      expect(createCalls(b.one)).toBe(1);
      gb.open();
      expect((await g.result("the first run", first)).code).toBe(0);
      expect(createCalls(b.one)).toBe(1);
    }));

  test("a late finish changes nothing and reports a possible duplicate", () =>
    guarded(async (g) => {
      const t = setup();
      t.seed("x", "filing");
      t.clock.advance(600_001);
      const gateA = g.gate();
      t.one.createGate = gateA.promise;
      const a = g.run(t.file("1", "--again"));
      await g.reach(t.one, "createCard", 1);

      const b = await g.result("run B", g.run(t.file("1", "--again")));
      expect(b.code).toBe(1);
      expect(b.err).toContain("is being filed");
      const drop = await g.result(
        "the drop",
        g.run(t.cli(["followup", "drop", "1", "--reason", "x", "--project", "p1"])),
      );
      expect(drop.code).toBe(1);
      expect(drop.err).toContain("is being filed");

      t.clock.advance(600_001);
      const gateC = g.gate();
      t.one.createGate = gateC.promise;
      const c = g.run(t.file("1", "--again"));
      await g.reach(t.one, "createCard", 2);
      const token = t.rows()[0]?.claim_token;

      gateA.open();
      const ra = await g.result("run A", a);
      expect(ra.code).toBe(1);
      expect(ra.err).toContain("was created but follow-up 1 was claimed or closed by another run");
      expect(t.rows()[0]).toMatchObject({ status: "filing", claim_token: token });

      gateC.open();
      expect((await g.result("run C", c)).code).toBe(0);
      expect(t.rows()[0]).toMatchObject({ status: "filed", filed_card: "FAKE-101" });
      expect(newCards(t.one)).toHaveLength(2);
    }));
});
