/** The findings of a run go to the owner as one ask, and wait for the end of quiet hours. */
import { describe, expect, test } from "bun:test";
import { gapStep } from "../../../src/tick/gap.ts";
import { config, findingWorld, HOUR } from "../../helpers/finding-world.ts";

const noCost = () => ({ count: 0, unit: null, cost: 0, costs: {} });

describe("the report of findings", () => {
  test("two findings make one ask with cause, loss, fix and answer line", () => {
    const w = findingWorld();
    const a = w.file("wait-left-to-session");
    const b = w.file("gate-repeats");
    const sent = gapStep(w.store, config, w.clock.now(), noCost);
    expect(sent.sort()).toEqual([a, b].sort());
    const asks = w.toOwner();
    expect(asks).toHaveLength(1);
    expect(asks[0]?.type).toBe("ask");
    const text = asks[0]?.text ?? "";
    const expected: [number, string][] = [
      [a, "wait-left-to-session"],
      [b, "gate-repeats"],
    ];
    for (const [id, name] of expected) {
      expect(text).toContain(
        `Finding ${id}: cause of ${name}. Loss in 7 days: 6.0 idle slot-hours, 170 rows. Proposed fix: fix of ${name}.`,
      );
      expect(text).toContain(`Answer "finding ${id} yes" or "finding ${id} no <reason>".`);
    }
    const reports = w.store.gapChanges().filter((c) => c.change === "report");
    expect(reports.map((c) => c.gap_id).sort()).toEqual([a, b].sort());
    expect(new Set(reports.map((c) => c.detail.message)).size).toBe(1);
    expect(w.gap(a).state).toBe("reported");
    expect(w.gap(a).waiting_at).toBeNull();
  });

  test("it counts as one of the 3 reports a day", () => {
    const w = findingWorld();
    w.file("one");
    w.file("two");
    gapStep(w.store, config, w.clock.now(), noCost);
    expect(w.toOwner()).toHaveLength(1);
    for (const resource of ["x", "y", "z"]) {
      w.store.saveGap({
        project: "p",
        cause_kind: "deploy",
        resource,
        state: "open",
        cards: ["A-1", "B-1"],
        count_at_report: 0,
        waiting_at: w.clock.now(),
        landed_at: null,
      });
    }
    w.clock.advance(HOUR);
    // The gaps have no blockers, so only the daily limit is under test: 2 of 3 slots remain.
    const sent = gapStep(w.store, config, w.clock.now(), noCost);
    expect(sent.length).toBeLessThanOrEqual(2);
  });

  test("inside quiet hours nothing is sent until they end", () => {
    const w = findingWorld(Date.UTC(2026, 11, 9, 23, 0));
    w.file("one");
    w.file("two");
    expect(gapStep(w.store, config, w.clock.now(), noCost)).toEqual([]);
    expect(w.toOwner()).toHaveLength(0);
    w.clock.advance(10 * HOUR);
    expect(gapStep(w.store, config, w.clock.now(), noCost)).toHaveLength(2);
    expect(w.toOwner()).toHaveLength(1);
  });
});
