import { describe, expect, test } from "bun:test";
import type { RankKey } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { compareCards } from "../../../src/trackers/rank.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { M1, world } from "../../helpers/tl-wake-world.ts";

const card = (
  id: string,
  priority: number,
  extra: { milestone?: string; milestoneOrder?: number; createdAt?: number } = {},
) => ({
  id: LinearId.parse(id),
  priority,
  kind: null,
  blocks: [],
  milestone: "M1",
  milestoneOrder: 1,
  projectId: "pr",
  createdAt: 1,
  ...extra,
});
const current = new Map([["pr", "M1"]]);

describe("rank and start order that stay as they are", () => {
  test("priority, then age, with milestone before priority", () => {
    const urgentLater = card("A-1", 1, { milestone: "M2", milestoneOrder: 2 });
    const lowNow = card("A-2", 4);
    const keys: RankKey[] = ["milestone", "priority", "age"];
    expect(compareCards(lowNow, urgentLater, current, keys)).toBeLessThan(0);
    const older = card("A-3", 3, { createdAt: 1 });
    const newer = card("A-4", 3, { createdAt: 2 });
    expect(compareCards(older, newer, current)).toBeLessThan(0);
  });

  test("a reviewed Urgent draft no longer holds the Todo card", async () => {
    const w = world();
    w.fake.put("A-1", "Backlog", "urgent draft", "", { ...M1, priority: 1 });
    w.fake.put("A-2", "Todo", "medium todo", "", { ...M1, priority: 3 });
    for (const card_id of ["A-1", "A-2"]) {
      w.store.addSpecReview({
        card_id,
        round: 1,
        verdict: "PASS",
        reply: "",
        draft_sha256: "x",
        draft: null,
      });
      seedSpecState(w.store, card_id, "PASS");
    }
    expect(await w.pass(1)).toBe("A-2");
  });
});
