import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";

const backlog = { id: "b1", name: "Backlog", type: "backlog" };
const input = { title: "T", description: "D", project: "P" };
const id = (s: string) => LinearId.parse(s);

describe("FakeTracker createCard", () => {
  test("makes numbered cards in the backlog state", async () => {
    const fake = new FakeTracker([backlog]);
    expect(fake.nextNumber).toBe(100);
    const first = await fake.createCard(input);
    expect(first.ok ? String(first.value.id) : null).toBe("FAKE-100");
    expect(first.ok && first.value.state.id).toBe("b1");
    const read = await fake.card(id("FAKE-100"));
    expect(read.ok && read.value.description).toBe("D");
    const second = await fake.createCard({ title: "U", description: "E", project: "P" });
    expect(second.ok ? String(second.value.id) : null).toBe("FAKE-101");
    expect(fake.calls).toEqual([
      { op: "createCard", title: "T", description: "D", project: "P" },
      { op: "card", id: "FAKE-100" },
      { op: "createCard", title: "U", description: "E", project: "P" },
    ]);
  });

  test("without a backlog state it fails, records the call and adds no card", async () => {
    const fake = new FakeTracker([{ id: "t1", name: "Todo", type: "unstarted" }]);
    expect(fake.nextNumber).toBe(100);
    const res = await fake.createCard(input);
    expect(res).toEqual({
      ok: false,
      error: { kind: "request-failed", detail: "fake: no backlog state" },
    });
    expect(fake.cards.size).toBe(0);
    expect(fake.calls).toHaveLength(1);
  });

  test("stores the card in the backlog-type state, not an earlier state of the same name", async () => {
    const fake = new FakeTracker([
      { id: "u1", name: "Backlog", type: "unstarted" },
      { id: "b1", name: "Backlog", type: "backlog" },
    ]);
    expect(fake.nextNumber).toBe(100);
    const res = await fake.createCard(input);
    expect(res.ok ? res.value.state.id : null).toBe("b1");
    expect(fake.cards.get("FAKE-100")?.state.id).toBe("b1");
  });

  test("an injected failure creates no card", async () => {
    const fake = new FakeTracker([backlog]);
    expect(fake.nextNumber).toBe(100);
    fake.failOps.add("createCard");
    const res = await fake.createCard(input);
    expect(res).toEqual({ ok: false, error: fake.failOnlyWith });
    expect(fake.cards.size).toBe(0);
  });

  test("createGate holds the card back after the call is recorded", async () => {
    const fake = new FakeTracker([backlog]);
    expect(fake.createGate).toBeNull();
    let open = () => {};
    fake.createGate = new Promise<void>((r) => {
      open = r;
    });
    const pending = fake.createCard(input);
    await fake.waitForCalls("createCard", 1);
    expect(fake.cards.has("FAKE-100")).toBe(false);
    open();
    const res = await pending;
    expect(fake.cards.has("FAKE-100")).toBe(true);
    expect(res.ok ? String(res.value.id) : null).toBe("FAKE-100");
  });
});

describe("FakeTracker cardGate and waitForCalls", () => {
  test("cardGate holds the answer until it resolves", async () => {
    const fake = new FakeTracker([backlog]);
    fake.put("A-1", "Backlog");
    expect(fake.cardGate).toBeNull();
    let open = () => {};
    fake.cardGate = new Promise<void>((r) => {
      open = r;
    });
    let answered = false;
    const pending = fake.card(id("A-1")).then((r) => {
      answered = true;
      return r;
    });
    await fake.waitForCalls("card", 1);
    // Enough turns for an ungated answer to pass through its promise chain.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(answered).toBe(false);
    open();
    expect((await pending).ok).toBe(true);
  });

  test("waitForCalls counts only the named op", async () => {
    const fake = new FakeTracker([backlog]);
    fake.put("A-1", "Backlog");
    expect(typeof fake.waitForCalls).toBe("function");
    await fake.comment(id("A-1"), "a");
    await fake.comment(id("A-1"), "b");
    await fake.waitForCalls("comment", 2);

    const other = new FakeTracker([backlog]);
    other.put("A-1", "Backlog");
    let done = false;
    const waiting = other.waitForCalls("comment", 2).then(() => {
      done = true;
    });
    await other.comment(id("A-1"), "a");
    await other.states();
    await Promise.resolve();
    expect(done).toBe(false);
    await other.comment(id("A-1"), "b");
    await waiting;
    expect(done).toBe(true);
  });
});
