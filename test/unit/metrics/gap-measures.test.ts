/** `devd gap measures`: the slow loop's three target measures, computed from stored events. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { gapMeasures, measureLines } from "../../../src/metrics/gap-measures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 8, 10, 0);

function world() {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(NOW));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const raw = new Database(path);
  /** Stores an event `ago` days before now; returns its id. */
  const event = (kind: string, ago: number, data: Record<string, unknown>): number =>
    Number(
      raw.run("INSERT INTO events (at, kind, data) VALUES (?, ?, ?)", [
        NOW - ago * DAY,
        kind,
        JSON.stringify(data),
      ]).lastInsertRowid,
    );
  const need = (card: string, ago: number, kind: string, resource: string): number =>
    event("owner_need.added", ago, {
      card,
      what: `needs ${resource}`,
      project: "p",
      by: "eng",
      kind,
      resource,
    });
  const gap = (resource: string, state: "fixed" | "reported") =>
    store.saveGap({
      project: "p",
      cause_kind: "test-environment",
      resource,
      state,
      cards: [],
      count_at_report: 2,
      waiting_at: null,
      landed_at: null,
    });
  /** Stores a change of a gap `ago` days before now. */
  const change = (
    id: number,
    kind: "check" | "report",
    ago: number,
    detail: Record<string, string>,
  ) => {
    const row = store.addGapChange(id, kind, "devd", detail);
    raw.run("UPDATE gap_changes SET at = ? WHERE id = ?", [NOW - ago * DAY, row]);
  };
  /** A gap whose fix landed `landed` days ago, reopened `reopened` days after landing. */
  const fix = (resource: string, landed: number, reopened?: number): void => {
    const id = gap(resource, "fixed");
    change(id, "check", landed, { result: "fix-landed" });
    if (reopened !== undefined) change(id, "check", landed - reopened, { result: "reopened" });
  };
  return { store, event, need, fix, gap, change };
}

describe("devd gap measures", () => {
  test("counts requests, duplicates and reopened fixes for the window asked", () => {
    const w = world();
    w.need("A-1", 20, "test-environment", "host-a"); // open, never ended
    w.need("O-1", 10, "credential", "key-x");
    w.event("card.moved", 0.5, { card: "O-1", state: "done" }); // closes after the filing below
    w.need("C-1", 1, "credential", "key-x"); // duplicate of O-1, which closes later
    w.need("C-2", 2, "test-environment", "lonely");
    w.need("C-3", 5, "test-environment", "staging-host"); // duplicate of A-1 only after the merge
    w.need("C-4", 5, "test-environment", "rig-z");
    w.need("C-0", 40, "test-environment", "old-host");
    w.event("gap.resource-merged", 6, {
      project: "p",
      kind: "test-environment",
      from: "staging-host",
      into: "host-a",
      by: "em",
      reason: "same rig",
    });
    w.fix("fix-a", 20, 5);
    w.fix("fix-b", 20, 15);
    w.fix("fix-c", 20);
    w.fix("fix-d", 10, 2);

    const week = gapMeasures(w.store, NOW, 7);
    expect([week.requests, week.duplicates, week.reopened, week.landed]).toEqual([4, 2, 1, 3]);
    const three = gapMeasures(w.store, NOW, 3);
    expect([three.requests, three.duplicates, three.reopened, three.landed]).toEqual([2, 1, 1, 3]);
    const [first, second, third] = measureLines(week);
    expect(first).toContain(": 4");
    expect(second).toContain("2 of 4");
    expect(third).toContain("1 of 3");
    const [first3, second3, third3] = measureLines(three);
    expect(first3).toContain(": 2");
    expect(second3).toContain("1 of 2");
    expect(third3).toBe(third);
    expect(first3).not.toBe(first);
    expect(second3).not.toBe(second);
  });

  test("does not count a request after a report of its gap, and skips a record with no cause", () => {
    const w = world();
    w.need("A-1", 20, "test-environment", "host-a");
    w.need("B-1", 3, "test-environment", "host-a");
    w.event("owner_need.added", 2, { card: "D-1", what: "old record", by: "eng" });
    const before = gapMeasures(w.store, NOW, 7);
    expect([before.requests, before.duplicates, before.skipped]).toEqual([2, 1, 1]);
    expect(measureLines(before)[1]).toContain("1 skipped");
    w.change(w.gap("host-a", "reported"), "report", 10, { message: "1" });
    expect(gapMeasures(w.store, NOW, 7).duplicates).toBe(0);
  });

  test("the fixes line counts the steps of findings and gaps together", () => {
    const w = world();
    const ids = [w.gap("a", "reported"), w.gap("b", "reported"), w.gap("c", "reported")];
    for (const id of ids) w.change(id, "report", 3, { message: "1" });
    w.store.addGapChange(ids[0] ?? 0, "answer", "owner", { answer: "approve", reason: "" });
    w.store.addGapChange(ids[1] ?? 0, "answer", "owner", { answer: "decline", reason: "no" });
    w.store.addGapChange(ids[0] ?? 0, "fix-card", "em", { approval: 1, card: "F-1" });
    const line = measureLines(gapMeasures(w.store, NOW, 7))[2];
    expect(line).toBe(
      "fixes landed 14 to 28 days ago that reopened within 14 days: 0 of 0 (reported 3, answered 2 (yes 1), fix cards 1, landed 0)",
    );
  });
});
