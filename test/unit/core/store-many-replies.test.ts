import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(): Store {
  const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!res.ok) throw new Error("store");
  return res.value;
}

describe("many replies to one ask", () => {
  test("answerMessage twice stores two replies, both pending for the asker", () => {
    const store = open();
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "q",
    });
    const a = store.answerMessage(ask, "em", "one");
    const b = store.answerMessage(ask, "em", "two");
    expect(a.ok && b.ok).toBe(true);
    const got = store.pendingMessages(["tl:p"]).filter((m) => m.reply_to === ask);
    expect(got.map((m) => m.text)).toEqual(["one", "two"]);
    const tell = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: "tl:p",
      text: "t",
    });
    const max = store.maxMessageId();
    expect(store.answerMessage(tell, "tl:p", "x")).toMatchObject({ error: { kind: "not-an-ask" } });
    expect(store.answerMessage(999, "tl:p", "x")).toMatchObject({ error: { kind: "unknown" } });
    expect(store.maxMessageId()).toBe(max);
  });

  test("addMessage accepts reply_to in the same conversation and refuses others", () => {
    const store = open();
    const fromAuto = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "auto:tl:devd",
      to: "owner",
      text: "a",
    });
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:devd",
      to: "owner",
      text: "q",
    });
    const other = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:devd",
      to: "em",
      text: "o",
    });
    const ownerEm = store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "o",
    });
    const types: Array<"message" | "ask"> = ["message", "ask"];
    for (const type of types) {
      const first = store.addMessage({
        kind: "session-answer",
        type,
        from: "owner",
        to: "tl:devd",
        text: "r",
        reply_to: fromAuto,
      });
      const cases = [
        { id: first, target: fromAuto },
        {
          id: store.addMessage({
            kind: "session-answer",
            type,
            from: "auto:owner",
            to: "tl:devd",
            text: "r",
            reply_to: ask,
          }),
          target: ask,
        },
        {
          id: store.addMessage({
            kind: "session-answer",
            type,
            from: "tl:devd",
            to: "owner",
            text: "r",
            reply_to: first,
          }),
          target: first,
        },
      ];
      for (const c of cases) {
        const row = store.getMessage(c.id);
        expect([row?.type, row?.reply_to]).toEqual([type, c.target]);
      }
      const max = store.maxMessageId();
      for (const reply_to of [999, other, ownerEm])
        expect(() =>
          store.addMessage({
            kind: "session-answer",
            type,
            from: "owner",
            to: "tl:devd",
            text: "r",
            reply_to,
          }),
        ).toThrow();
      expect(store.maxMessageId()).toBe(max);
    }
  });

  test("answerOwnerAsk refuses what is not an ask to owner", () => {
    const store = open();
    expect(store.answerOwnerAsk).toBeDefined();
    const tell = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: "owner",
      text: "t",
    });
    const toTl = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "tl:p",
      text: "q",
    });
    const max = store.maxMessageId();
    for (const id of [999, tell, toTl])
      expect(store.answerOwnerAsk(id, "x", 1)).toBe("not-an-owner-ask");
    expect(store.maxMessageId()).toBe(max);
    expect(store.eventsOfKind("owner.reply")).toHaveLength(0);
  });

  test("answerOwnerAsk is closed by a later owner message to the sender only", () => {
    const writers: Array<(s: ReturnType<typeof open>, ask: number) => void> = [
      (s, ask) => void s.answerMessage(ask, "owner", "w"),
      (s) =>
        void s.addMessage({
          kind: "owner-line",
          type: "message",
          from: "owner",
          to: "em",
          text: "w",
        }),
      (s) =>
        void s.addMessage({
          kind: "session-tell",
          type: "message",
          from: "auto:owner",
          to: "em",
          text: "w",
        }),
    ];
    for (const write of writers) {
      const store = open();
      expect(store.answerOwnerAsk).toBeDefined();
      const ask = store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "em",
        to: "owner",
        text: "q",
      });
      write(store, ask);
      const max = store.maxMessageId();
      expect(store.answerOwnerAsk(ask, "x", 1)).toBe("closed");
      expect(store.maxMessageId()).toBe(max);
      expect(store.eventsOfKind("owner.reply")).toHaveLength(0);
    }
    const early = open();
    early.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "old",
    });
    const a1 = early.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "q",
    });
    early.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "tl:p",
      text: "other",
    });
    expect(typeof early.answerOwnerAsk(a1, "x", 1)).toBe("number");
  });

  test("answerOwnerAsk repeats, ignores other events and rolls back on a failed event", () => {
    const store = open();
    expect(store.answerOwnerAsk).toBeDefined();
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "q",
    });
    store.appendEvent("owner.reply", { update: 1, ask: ask + 50 });
    store.appendEvent("owner.reply", { update: 2, ask });
    const id = store.answerOwnerAsk(ask, "x", 1);
    expect(typeof id).toBe("number");
    const ev = store.eventsOfKind("owner.reply").at(-1);
    expect(ev?.data).toEqual({ update: 1, ask });
    const max = store.maxMessageId();
    const events = store.eventsOfKind("owner.reply").length;
    expect(store.answerOwnerAsk(ask, "y", 1)).toBe("repeat");
    expect(store.maxMessageId()).toBe(max);
    expect(store.eventsOfKind("owner.reply")).toHaveLength(events);

    const s2 = open();
    const a2 = s2.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "q",
    });
    const real = s2.appendEvent.bind(s2);
    s2.appendEvent = () => {
      throw new Error("boom");
    };
    const before = s2.maxMessageId();
    expect(() => s2.answerOwnerAsk(a2, "x", 7)).toThrow("boom");
    expect(s2.maxMessageId()).toBe(before);
    s2.appendEvent = real;
    expect(typeof s2.answerOwnerAsk(a2, "x", 7)).toBe("number");
    expect(s2.eventsOfKind("owner.reply")).toHaveLength(1);
    expect(s2.messagesOf(["owner"]).filter((m) => m.reply_to === a2)).toHaveLength(1);
  });
});
