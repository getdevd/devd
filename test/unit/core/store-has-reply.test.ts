import { describe, expect, test } from "bun:test";
import { sendWorld } from "../../helpers/send.ts";

describe("hasReply", () => {
  test("an ask is replied to once its recipient writes to its sender later", () => {
    const { store, send } = sendWorld();
    expect(typeof store.hasReply).toBe("function");
    const ask = send("ask", "tl:a", "owner");
    expect(store.hasReply(ask)).toBe(false);
    send("message", "tl:a", "owner");
    send("message", "owner", "tl:b");
    send("message", "x", "tl:a");
    expect(store.hasReply(ask)).toBe(false);
    send("message", "owner", "tl:a");
    expect(store.hasReply(ask)).toBe(true);
  });

  test("an ask from the recipient, with a reply_to, and an auto reply count", () => {
    const { store, send } = sendWorld();
    expect(typeof store.hasReply).toBe("function");
    const a1 = send("ask", "tl:a", "owner");
    const other = send("message", "em", "tl:a");
    send("ask", "owner", "tl:a", other);
    expect(store.hasReply(a1)).toBe(true);
    const a2 = send("ask", "tl:a", "em");
    send("message", "auto:em", "tl:a");
    expect(store.hasReply(a2)).toBe(true);
  });

  test("a reply before the ask does not count", () => {
    const { store, send } = sendWorld();
    expect(typeof store.hasReply).toBe("function");
    send("message", "owner", "tl:a");
    expect(store.hasReply(send("ask", "tl:a", "owner"))).toBe(false);
  });

  test("an unknown id and a message are false", () => {
    const { store, send } = sendWorld();
    expect(typeof store.hasReply).toBe("function");
    const msg = send("message", "tl:a", "owner");
    send("message", "owner", "tl:a");
    expect(store.hasReply(msg)).toBe(false);
    expect(store.hasReply(999)).toBe(false);
  });
});
