/** The store applies the route table at every write, for every recipient. */
import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewMessage, Store } from "../../../src/core/store.ts";

function open() {
  const opened = Store.open(":memory:", new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

const note = (to: string, extra: Partial<NewMessage> = {}): NewMessage => ({
  type: "message",
  from: "devd",
  to,
  text: "X-1 ended (done)",
  ...extra,
});

describe("a write with no kind", () => {
  test("throws and stores nothing", () => {
    const store = open();
    const before = store.maxMessageId();
    // A value outside the type check, such as a parsed one, can still leave the kind out.
    const send = () => Reflect.apply(store.addMessage, store, [note("tl:p")]);
    expect(send).toThrow("no kind");
    expect(store.maxMessageId()).toBe(before);
  });
});

describe("a kind with handler none is a record", () => {
  test("it is stored read for a team lead, and is never pending", () => {
    const store = open();
    const id = store.addDevdMessage({ kind: "engineer-ended-done", ...note("tl:p") });
    expect(store.getMessage(id)).toMatchObject({ quiet: 1, message_kind: "engineer-ended-done" });
    expect(store.getMessage(id)?.acked_at).not.toBeNull();
    expect(store.pendingMessages(["tl:p"])).toEqual([]);
  });

  test("it is a record whoever it is addressed to", () => {
    const store = open();
    const id = store.addDevdMessage({ kind: "card-landed", ...note("em") });
    expect(store.getMessage(id)?.quiet).toBe(1);
    expect(store.pendingMessages(["em"])).toEqual([]);
  });

  test("an ask, a reply and a message the owner must clear are never records", () => {
    const store = open();
    const first = store.addDevdMessage({ kind: "card-ready", ...note("tl:p") });
    const refused = [
      note("tl:p", { type: "ask" }),
      note("tl:p", { reply_to: first }),
      note("em", { owner_must_clear: true }),
    ];
    for (const m of refused)
      expect(() => store.addDevdMessage({ kind: "engineer-ended-done", ...m })).toThrow("record");
    expect(store.maxMessageId()).toBe(first);
  });
});

describe("a kind with a handler goes only to that handler", () => {
  test("handler lead: a team lead address stores pending; the operator address throws", () => {
    const store = open();
    expect(() => store.addDevdMessage({ kind: "engineer-ended-blocked", ...note("ops") })).toThrow(
      "engineer-ended-blocked",
    );
    expect(() => store.addDevdMessage({ kind: "engineer-ended-blocked", ...note("ops") })).toThrow(
      "ops",
    );
    const id = store.addDevdMessage({ kind: "engineer-ended-blocked", ...note("tl:p") });
    expect(store.pendingMessages(["tl:p"]).map((m) => m.id)).toEqual([id]);
  });

  test("handler ops: a team lead address throws", () => {
    const store = open();
    expect(() => store.addDevdMessage({ kind: "tick-error-run", ...note("tl:p") })).toThrow(
      "tick-error-run",
    );
    expect(store.pendingMessages(["tl:p"])).toEqual([]);
  });

  test("handler ops: the EM stores pending, and a message to the owner moves to the EM", () => {
    const store = open();
    const id = store.addDevdMessage({ kind: "tick-error-run", ...note("owner") });
    expect(store.getMessage(id)?.to_addr).toBe("em");
    expect(store.pendingMessages(["em"]).map((m) => m.id)).toEqual([id]);
  });

  test("handler sender-chosen: the address of the send site is kept", () => {
    const store = open();
    const id = store.addDevdMessage({ kind: "wait-ended", ...note("eng:A-1") });
    expect(store.pendingMessages(["eng:A-1"]).map((m) => m.id)).toEqual([id]);
  });
});
