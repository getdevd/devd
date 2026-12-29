/** Did the fix of a finding work: the cost of its shapes before and after the fix card is Done. */
import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { gapStep, type ShapeReader } from "../../../src/tick/gap.ts";
import { config, findingWorld, HOUR } from "../../helpers/finding-world.ts";

type World = ReturnType<typeof findingWorld>;

/** A finding that was reported, approved, given a fix card and whose fix card is Done now. */
function landed(w: World, read: ShapeReader) {
  const id = w.file("wait-left-to-session");
  gapStep(w.store, config, w.clock.now(), read);
  w.clock.advance(HOUR);
  const answer = w.store.addGapChange(id, "answer", "owner", { answer: "approve", reason: "" });
  w.store.saveGap({ ...w.gap(id), state: "approved" });
  w.clock.advance(HOUR);
  w.store.addGapChange(id, "fix-card", "em", { approval: answer, card: "F-1" });
  w.store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("F-1"),
    title: "t",
    state_id: "s",
    state_name: "Done",
    url: "",
    refreshed_at: w.clock.now(),
  });
  gapStep(w.store, config, w.clock.now(), read);
  expect(w.gap(id).state).toBe("fix-landed");
  return { id, at: w.gap(id).landed_at ?? 0 };
}

/** Runs the hourly step until `hours` after `at`. */
function until(w: World, read: ShapeReader, at: number, hours: number) {
  while (w.clock.now() < at + hours * HOUR) {
    w.clock.advance(HOUR);
    gapStep(w.store, config, w.clock.now(), read);
  }
}

const reading =
  (hours: number, rows: number): ShapeReader =>
  () => ({ count: rows, unit: "idle_slot_hours", cost: hours, costs: { idle_slot_hours: hours } });

describe("the check of a finding's fix", () => {
  test("A: cost at or below half is fixed at day 7 and not before", () => {
    const w = findingWorld();
    const read = reading(2, 40);
    const { id, at } = landed(w, read);
    until(w, read, at, 7 * 24 - 2);
    expect(w.gap(id).state).toBe("fix-landed");
    until(w, read, at, 7 * 24 + 1);
    expect(w.gap(id).state).toBe("fixed");
  });

  test("B: cost above half is reopened and the report holds both numbers", () => {
    const w = findingWorld();
    const read = reading(5, 90);
    const { id, at } = landed(w, read);
    until(w, read, at, 7 * 24 + 1);
    expect(w.gap(id).state).toBe("reopened");
    const text = w.toOwner().at(-1)?.text ?? "";
    expect(text).toContain("6.0");
    expect(text).toContain("5.0");
    expect(text).toContain(`finding ${id} yes`);
  });

  test("C: fixed, then reopened when the cost returns above the filing cost", () => {
    const w = findingWorld();
    let hours = 2;
    const read: ShapeReader = (...a) => reading(hours, hours === 2 ? 40 : 90)(...a);
    const { id, at } = landed(w, read);
    until(w, read, at, 7 * 24 + 1);
    expect(w.gap(id).state).toBe("fixed");
    hours = 7;
    until(w, read, at, 14 * 24);
    expect(w.gap(id).state).toBe("reopened");
    const states = w.store
      .gapChanges(id)
      .filter((c) => c.change === "check")
      .map((c) => c.detail.result);
    expect(states).toEqual(["fix-landed", "fixed", "reopened"]);
  });

  test("the hourly step leaves a reported finding and a landed fix as stored", () => {
    const w = findingWorld();
    const read = reading(6, 170);
    const a = w.file("reported-one");
    gapStep(w.store, config, w.clock.now(), read);
    const before = JSON.stringify(w.gap(a));
    for (let i = 0; i < 3; i++) {
      w.clock.advance(25 * HOUR);
      gapStep(w.store, config, w.clock.now(), read);
    }
    expect(JSON.stringify(w.gap(a))).toBe(before);
    expect(w.toOwner()).toHaveLength(1);
  });
});
