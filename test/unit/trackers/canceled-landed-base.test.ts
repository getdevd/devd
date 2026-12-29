import { describe, expect, test } from "bun:test";
import type { Connection } from "../../../src/core/config.ts";
import { type OpenConnection, refuseCardContent } from "../../../src/trackers/cards.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";

const AC = "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

function setup(state: string): OpenConnection {
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-doing", name: "In Progress" },
    { id: "s-done", name: "Done", type: "completed" },
    { id: "s-canceled", name: "Canceled", type: "canceled" },
  ]);
  fake.put("A-1", "Todo", "t", AC);
  fake.put("A-2", state, "base", AC);
  fake.links.push({ blocker: "A-2", blocked: "A-1" });
  return { name: "one", connection, tracker: fake, redact: (t) => t };
}

const card = { id: "A-1", title: "t", description: AC };

describe("a base that devd landed", () => {
  test("a Canceled base with a rejected landing does not bar the card", async () => {
    expect(await refuseCardContent(setup("Canceled"), card, () => true)).toBeNull();
    expect(await refuseCardContent(setup("Canceled"), card, () => "no PASS verdict")).toBeNull();
  });

  test("an In Progress base bars the card", async () => {
    const text = await refuseCardContent(setup("In Progress"), card, () => false);
    expect(text).toContain("waits for A-2 (In Progress)");
  });

  test("a Done base with a rejected landing bars the card", async () => {
    const text = await refuseCardContent(setup("Done"), card, () => true);
    expect(text).toContain("waits for A-2");
  });

  test("a Done base with an accepted record does not bar the card", async () => {
    expect(await refuseCardContent(setup("Done"), card, () => false)).toBeNull();
  });
});
