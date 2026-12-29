import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { connectionOf } from "../../../src/tick/finish.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { listBacklog } from "../../../src/trackers/cards.ts";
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

/** The helpers load inside the test, so a base without them fails by assertion. */
async function rank() {
  const mod = await import("../../../src/trackers/rank.ts");
  expect(mod.holdsBack).toBeDefined();
  expect(mod.nextReview).toBeDefined();
  return mod;
}

describe("one order for every state", () => {
  test("the next review is the first draft that is not skipped", async () => {
    const { nextReview } = await rank();
    const drafts = [card("A-1", 1), card("A-2", 3)];
    expect(String(nextReview(drafts, () => false)?.id)).toBe("A-1");
    expect(String(nextReview(drafts, (c) => String(c.id) === "A-1")?.id)).toBe("A-2");
  });

  test("a draft holds back a lower priority card of its milestone only", async () => {
    const { holdsBack } = await rank();
    expect(holdsBack(card("A-1", 1), card("A-2", 3))).toBe(true);
    expect(holdsBack(card("A-1", 3), card("A-2", 3))).toBe(false);
    expect(holdsBack(card("A-1", 1), card("A-2", 3, { milestone: "M2" }))).toBe(false);
    expect(holdsBack(card("A-1", 3), card("A-2", 0))).toBe(true);
  });
});

describe("the wake names the top unreviewed draft", () => {
  const seed = (w: ReturnType<typeof world>) => {
    w.fake.put("A-1", "Backlog", "medium draft", "", { ...M1, priority: 3 });
    w.fake.put("A-2", "Backlog", "urgent draft", "", { ...M1, priority: 1 });
    w.fake.put("A-3", "Todo", "medium todo", "", { ...M1, priority: 3 });
    w.store.addSpecReview({
      card_id: "A-3",
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: "x",
      draft: null,
    });
    seedSpecState(w.store, "A-3", "PASS");
  };

  test("an Urgent draft is named before a Medium Todo card starts", async () => {
    const w = world();
    seed(w);
    const named = await w.pass(1);
    expect(named).toBe("A-2");
    const text = w.told.at(-1)?.text ?? "";
    expect(text).toContain("A-2 needs grooming");
    expect(text).not.toContain("A-3");
  });

  test("a pinned Low draft does not hide an Urgent draft that holds the Todo card", async () => {
    const w = world();
    seed(w);
    w.fake.put("A-4", "Backlog", "low pinned draft", "", { ...M1, priority: 4 });
    w.store.replacePins("p", ["A-4"]);
    const named = await w.pass(1);
    expect(named).toBe("A-4");
    expect(w.told.at(-1)?.text ?? "").not.toContain("A-3 is ready");
    w.store.addSpecReview({
      card_id: "A-4",
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: "x",
      draft: null,
    });
    seedSpecState(w.store, "A-4", "PASS");
    expect(await w.pass(20)).toBe("A-2");
  });

  test("a parked Urgent draft is skipped and the Todo card starts", async () => {
    const w = world();
    seed(w);
    recordPark(w.store, { card: "A-2", project: "p", reason: "wait", by: "tl", until: null });
    const named = await w.pass(1);
    expect(named).toBe("A-3");
    const text = w.told.at(-1)?.text ?? "";
    expect(text).toContain("Review A-1 first");
    expect(text).not.toContain("A-2");
  });
});

describe("devd card list --backlog order", () => {
  test("pinned first, then milestone, then priority", async () => {
    const w = world();
    w.fake.put("A-1", "Backlog", "urgent", "", { ...M1, priority: 1 });
    w.fake.put("A-2", "Backlog", "low pinned", "", { ...M1, priority: 4 });
    w.fake.put("A-3", "Backlog", "medium", "", { ...M1, priority: 3 });
    w.fake.put("A-4", "Backlog", "urgent later", "", {
      projectId: "pr",
      milestone: "M2",
      milestoneOrder: 2,
      priority: 1,
    });
    w.store.replacePins("p", ["A-2"]);
    const open = connectionOf(w.ctx, "p");
    if (open === null) throw new Error("no connection");
    const list = await listBacklog({ store: w.store, clock: w.clock }, open);
    if (!list.ok) throw new Error("list failed");
    expect(list.value.map((c) => String(c.id))).toEqual(["A-2", "A-1", "A-4", "A-3"]);
  });
});
