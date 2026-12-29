import { describe, expect, test } from "bun:test";
import { sendWorld } from "../../helpers/send.ts";

const types: readonly ("ask" | "message")[] = ["ask", "message"];
const links: readonly ("other" | "none")[] = ["other", "none"];
const ids = (rows: readonly { id: number }[]) => rows.map((r) => r.id);

describe("openAsksFrom", () => {
  test("a later message from the recipient or its auto address closes the ask", () => {
    const { store, send } = sendWorld();
    expect(typeof store.openAsksFrom).toBe("function");
    const ask = send("ask", "A", "B");
    expect(ids(store.openAsksFrom(["A"]))).toEqual([ask]);
    send("message", "auto:C", "A");
    send("message", "B", "C");
    send("message", "C", "A");
    send("ask", "A", "B");
    store.ackMessages([ask], ["B"]);
    expect(ids(store.openAsksFrom(["A"]))).toContain(ask);
    const reply = send("ask", "B", "A", 1);
    expect(ids(store.openAsksFrom(["A"]))).not.toContain(ask);
    store.ackMessages([reply], ["A"]);
    expect(ids(store.openAsksFrom(["A"]))).not.toContain(ask);
  });

  for (const from of ["B", "auto:B"]) {
    for (const type of types) {
      for (const link of links) {
        test(`a ${type} from ${from} with ${link} reply_to closes the ask`, () => {
          const { store, send } = sendWorld();
          expect(typeof store.openAsksFrom).toBe("function");
          const other = send("message", "x", "A");
          const ask = send("ask", "A", "B");
          expect(ids(store.openAsksFrom(["A"]))).toEqual([ask]);
          send(type, from, "A", link === "other" ? other : undefined);
          expect(store.openAsksFrom(["A"])).toEqual([]);
        });
      }
    }
  }

  test("an auto reply and a smaller id", () => {
    const { store, send } = sendWorld();
    expect(typeof store.openAsksFrom).toBe("function");
    send("message", "B", "A");
    const ask = send("ask", "A", "B");
    expect(ids(store.openAsksFrom(["A"]))).toEqual([ask]);
    send("message", "auto:B", "A");
    expect(store.openAsksFrom(["A"])).toEqual([]);
  });

  test("one reply closes every older ask to that recipient, a follow-up reopens", () => {
    const { store, send } = sendWorld();
    expect(typeof store.openAsksFrom).toBe("function");
    send("ask", "A", "B");
    send("ask", "A", "B");
    const toC = send("ask", "A", "C");
    send("message", "B", "A");
    expect(ids(store.openAsksFrom(["A"]))).toEqual([toC]);
    const follow = send("ask", "A", "B");
    expect(ids(store.openAsksFrom(["A"]))).toEqual([toC, follow]);
  });

  test("several addresses, messages never listed, no addresses lists nothing", () => {
    const { store, send } = sendWorld();
    expect(typeof store.openAsksFrom).toBe("function");
    const a = send("ask", "A", "B");
    const s = send("ask", "sid", "B");
    send("ask", "C", "B");
    send("message", "A", "B");
    expect(ids(store.openAsksFrom(["A", "sid"]))).toEqual([a, s]);
    expect(store.openAsksFrom([])).toEqual([]);
  });
});

describe("hasAutoReply", () => {
  test("false without a later auto message to the sender from the recipient", () => {
    const { store, send } = sendWorld();
    expect(typeof store.hasAutoReply).toBe("function");
    const ask = send("ask", "A", "B");
    expect(store.hasAutoReply(ask)).toBe(false);
    send("message", "B", "A");
    send("message", "auto:B", "C");
    send("message", "auto:C", "A");
    expect(store.hasAutoReply(ask)).toBe(false);
    send("message", "auto:B", "A");
    const early = send("message", "auto:B", "A");
    expect(early).toBeGreaterThan(ask);
    expect(store.hasAutoReply(ask)).toBe(true);
    const { store: s2, send: send2 } = sendWorld();
    send2("message", "auto:B", "A");
    expect(s2.hasAutoReply(send2("ask", "A", "B"))).toBe(false);
  });

  const cases: [string, "ask" | "message", "linked" | "other" | "none", boolean][] = [
    ["ask reply_to the ask", "ask", "linked", false],
    ["message reply_to the ask", "message", "linked", false],
    ["unrelated reply_to", "message", "other", false],
    ["no reply_to", "message", "none", false],
    ["acked", "message", "none", true],
  ];
  for (const [name, type, link, acked] of cases) {
    test(`true for an auto reply: ${name}`, () => {
      const { store, send } = sendWorld();
      expect(typeof store.hasAutoReply).toBe("function");
      const other = send("message", "x", "A");
      const ask = send("ask", "A", "B");
      const replyTo = link === "linked" ? ask : link === "other" ? other : undefined;
      const r = send(type, "auto:B", "A", replyTo);
      if (acked) store.ackMessages([r], ["A"]);
      expect(store.hasAutoReply(ask)).toBe(true);
    });
  }

  test("false for an unknown id and for a message", () => {
    const { store, send } = sendWorld();
    expect(typeof store.hasAutoReply).toBe("function");
    const msg = send("message", "A", "B");
    send("message", "auto:B", "A");
    expect(store.hasAutoReply(msg)).toBe(false);
    expect(store.hasAutoReply(999)).toBe(false);
  });
});
