/** A finding waits for the end of its retro run; the size rule reads unrounded totals. */
import { describe, expect, test } from "bun:test";
import { findingSizeRefusal } from "../../../src/core/gap.ts";
import { gapStep } from "../../../src/tick/gap.ts";
import { config, findingWorld, HOUR } from "../../helpers/finding-world.ts";

const noCost = () => ({ count: 0, unit: null, cost: 0, costs: {} });

describe("one ask for one run", () => {
  test("findings are not sent while their retro session is live", () => {
    const w = findingWorld();
    w.store.insertSession({
      session_id: "r1",
      name: "retro:2026-12-09",
      role: "retro",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "r1",
      cwd: "/w",
      status: "running",
      started_at: w.clock.now(),
      secret_hash: "h",
    });
    const a = w.file("first");
    gapStep(w.store, config, w.clock.now(), noCost);
    expect(w.toOwner()).toHaveLength(0);
    const b = w.file("second");
    w.store.deleteSession("r1");
    w.clock.advance(HOUR);
    const sent = gapStep(w.store, config, w.clock.now(), noCost);
    expect(sent.sort()).toEqual([a, b].sort());
    expect(w.toOwner()).toHaveLength(1);
  });
});

describe("the size rule", () => {
  test("a total just below a minimum is refused though it rounds up to it", () => {
    const below = findingSizeRefusal([{ count: 1, costs: { gate_hours: 4.996 } }]);
    expect(below).toContain("below the size of a finding");
    expect(findingSizeRefusal([{ count: 1, costs: { gate_hours: 5 } }])).toBeNull();
  });
});
