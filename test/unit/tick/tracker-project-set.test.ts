/** The TL wake and the tick's start list name only cards inside the project's tracker projects. */
import { describe, expect, test } from "bun:test";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { GROOMED, world } from "../../helpers/tl-wake-world.ts";

const IN_P = { projectId: "pid-P", projectName: "P", project: "P" };
const IN_Q = { projectId: "pid-Q", projectName: "Q", project: "Q" };

function rig(withSet: boolean) {
  const w = world();
  w.config.tick = { ready_floor: 3 };
  if (withSet) {
    const p = w.config.projects?.p;
    if (p !== undefined) p.tracker_project = "P";
  }
  const worker = w.config.machines?.w1;
  if (worker !== undefined) worker.slots = 6;
  for (let n = 0; n < 6; n++) w.engineer(`E-${n}`, "running");
  // The cards of Q come first in pick order.
  w.fake.put("AQ-1", "Backlog", "q back", GROOMED, { ...IN_Q });
  w.fake.put("AQ-2", "Todo", "q todo", GROOMED, { ...IN_Q });
  w.fake.put("P-1", "Backlog", "p back 1", GROOMED, { ...IN_P });
  w.fake.put("P-2", "Backlog", "p back 2", GROOMED, { ...IN_P });
  w.fake.put("P-3", "Todo", "p todo", GROOMED, { ...IN_P });
  return w;
}

describe("the ready-low wake of a project with a tracker project", () => {
  test("names the Backlog cards of P and no card of Q", async () => {
    const w = rig(true);
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(1);
    const text = w.told[0]?.text ?? "";
    expect(text).toContain("P-1");
    expect(text).not.toContain("AQ-1");
    expect(text).not.toContain("AQ-2");
  });

  test("the same fixture with no set names the card of Q first (the path is reached)", async () => {
    const w = rig(false);
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.text).toContain("AQ-1");
  });
});
