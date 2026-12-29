import { describe, expect, test } from "bun:test";
import type { Connection } from "../../../src/core/config.ts";
import { type OpenConnection, refuseCardContent } from "../../../src/trackers/cards.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";

const AC = "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.";

function setup(bases: readonly { id: string; state: string }[]) {
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-doing", name: "In Progress" },
    { id: "s-done", name: "Done", type: "completed" },
    { id: "s-canceled", name: "Canceled", type: "canceled" },
  ]);
  fake.put("A-1", "Todo", "t", AC);
  for (const b of bases) {
    fake.put(b.id, b.state, "base", AC);
    fake.links.push({ blocker: b.id, blocked: "A-1" });
  }
  const open: OpenConnection = { name: "one", connection, tracker: fake, redact: (t) => t };
  return open;
}

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

const card = { id: "A-1", title: "t", description: AC };

describe("refuseCardContent with a canceled base", () => {
  test("a Canceled base does not bar the card", async () => {
    const open = setup([{ id: "A-2", state: "Canceled" }]);
    expect(await refuseCardContent(open, card, () => false)).toBeNull();
  });

  test("an In Progress base still bars the card", async () => {
    const open = setup([{ id: "A-2", state: "In Progress" }]);
    const text = await refuseCardContent(open, card, () => false);
    expect(text).toContain("waits for A-2 (In Progress)");
  });

  test("with one Canceled and one In Progress base, only the In Progress one bars", async () => {
    const open = setup([
      { id: "A-2", state: "Canceled" },
      { id: "A-3", state: "In Progress" },
    ]);
    const text = await refuseCardContent(open, card, () => false);
    expect(text).toContain("waits for A-3 (In Progress)");
    expect(text).not.toContain("A-2");
  });

  test("a base devd landed and does not accept still bars the card", async () => {
    const open = setup([{ id: "A-2", state: "Done" }]);
    expect(await refuseCardContent(open, card, (b) => b.endsWith("A-2"))).toContain(
      "waits for A-2",
    );
  });
});
