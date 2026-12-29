import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;

function open(clock: FakeClock): Store {
  const res = Store.open(join(tempDir(), "devd.db"), clock);
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

describe("tell expiry", () => {
  test("an unread tell older than 24 h leaves the inbox and stays in the message list", () => {
    const clock = new FakeClock(1_000_000);
    const store = open(clock);
    const old = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: "owner",
      text: "old",
    });
    clock.advance(2 * HOUR);
    const young = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: "owner",
      text: "young",
    });
    clock.advance(23 * HOUR);
    // old is 25 h old, young is 23 h old.
    expect(store.pendingMessages(["owner"]).map((m) => m.id)).toEqual([young]);
    expect(store.messagesOf(["owner"]).map((m) => m.id)).toEqual([old, young]);
    store.close();
  });

  test("an ask stays in the inbox after 24 h", () => {
    const clock = new FakeClock(1_000_000);
    const store = open(clock);
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "owner",
      text: "q",
    });
    clock.advance(30 * HOUR);
    expect(store.pendingMessages(["owner"]).map((m) => m.id)).toEqual([ask]);
    store.close();
  });

  test("a second poll tell with the same text expires the first", () => {
    const clock = new FakeClock(1_000_000);
    const store = open(clock);
    const first = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "owner",
      text: "poll error: x",
    });
    const other = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "owner",
      text: "poll error: y",
    });
    const second = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "owner",
      text: "poll error: x",
    });
    expect(store.pendingMessages(["owner"]).map((m) => m.id)).toEqual([other, second]);
    expect(store.messagesOf(["owner"]).map((m) => m.id)).toContain(first);
    store.close();
  });
});
