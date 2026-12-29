import { describe, expect, test } from "bun:test";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { world } from "../../helpers/tl-wake-world.ts";

const CRITERIA = "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: Check it.\n";

function parentAndWork() {
  const w = world();
  w.config.tick = { ready_floor: 20 };
  w.fake.put("A-1", "Backlog", "parent", "An epic with no criteria.");
  w.fake.put("A-2", "Done", "child", CRITERIA, { parent: "A-1" });
  w.fake.put("A-3", "Backlog", "work", CRITERIA);
  return w;
}

describe("ready-low skips a card that has sub-issues", () => {
  test("names the work card and not the parent", async () => {
    const w = parentAndWork();
    await wakeReadyLow(w.ctx, "p");
    const text = w.told[0]?.text ?? "";
    expect(text).toContain("A-3");
    expect(text).not.toContain("A-1");
  });

  test("a card with no sub-issue and no criteria is named with its gap", async () => {
    const w = world();
    w.config.tick = { ready_floor: 20 };
    w.fake.put("A-1", "Backlog", "bare", "Do it.");
    await wakeReadyLow(w.ctx, "p");
    const text = w.told[0]?.text ?? "";
    expect(text).toContain("A-1");
    expect(text).toContain("no numbered acceptance criteria");
  });

  test("a failed sub-issue read names the card and records one error", async () => {
    const w = parentAndWork();
    w.fake.failOps.add("hasSubIssues");
    await wakeReadyLow(w.ctx, "p");
    expect(w.told[0]?.text).toContain("A-1");
    const errors = w.store.eventsOfKind("tick.error");
    expect(errors.filter((e) => e.data.card === "A-1").length).toBe(1);
  });
});

describe("ready-low over many ticks", () => {
  test("20 ticks name the work card and never the parent", async () => {
    const w = world();
    w.config.tick = { ready_floor: 20 };
    w.fake.put("A-1", "Backlog", "parent", "An epic with no criteria.");
    w.fake.put("A-2", "Done", "child one", CRITERIA, { parent: "A-1" });
    w.fake.put("A-3", "Done", "child two", CRITERIA, { parent: "A-1" });
    w.fake.put("A-4", "Backlog", "work", CRITERIA);
    for (let i = 0; i < 20; i++) {
      await wakeReadyLow(w.ctx, "p");
      w.clock.advance(31 * 60_000);
    }
    expect(w.told.length).toBeGreaterThanOrEqual(1);
    expect(w.told.every((t) => t.text.includes("A-4") && !t.text.includes("A-1"))).toBe(true);
  });
});
