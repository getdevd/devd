import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(): Store {
  const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

function engineer(s: Store, card: string): void {
  s.insertSession({
    session_id: "s-new",
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: "s-new",
    cwd: "/",
    status: "running",
    started_at: 1_000,
  });
}

describe("hasCardDone after a card moved out of done", () => {
  test("a move from done to todo after the card.done reopens the card; its new Engineer stays", () => {
    const s = open();
    s.appendEvent("card.landed", { card: "A-1" });
    s.appendEvent("card.done", { card: "A-1" });
    s.setCardStage("A-1", "todo", "done", "test");
    s.setCardStage("A-1", "done", "todo", "test");
    engineer(s, "A-1");
    expect(s.hasCardDone("A-1")).toBe(false);
    // The accepted-done check ends the card only when hasCardDone is true.
    if (s.hasCardDone("A-1")) s.endCard("A-1", "done");
    expect(s.listSessions().filter((x) => x.state !== "ended")).toHaveLength(1);
  });

  test("a card.done with no later move out of done stays done and ends the Engineer", () => {
    const s = open();
    s.appendEvent("card.landed", { card: "A-1" });
    s.appendEvent("card.done", { card: "A-1" });
    s.setCardStage("A-1", "todo", "done", "test");
    engineer(s, "A-1");
    expect(s.hasCardDone("A-1")).toBe(true);
    s.endCard("A-1", "done");
    expect(s.listSessions().filter((x) => x.state !== "ended")).toHaveLength(0);
  });

  test("a move out of done of another card is ignored; a new card.done counts again", () => {
    const s = open();
    s.appendEvent("card.done", { card: "A-1" });
    s.setCardStage("B-1", "todo", "done", "test");
    s.setCardStage("B-1", "done", "todo", "test");
    expect(s.hasCardDone("A-1")).toBe(true);
    s.setCardStage("A-1", "todo", "done", "test");
    s.setCardStage("A-1", "done", "todo", "test");
    expect(s.hasCardDone("A-1")).toBe(false);
    s.appendEvent("card.done", { card: "A-1" });
    expect(s.hasCardDone("A-1")).toBe(true);
  });
});
