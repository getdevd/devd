import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewMessage, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WINDOW_MS = 10 * 60 * 1000;

function open() {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { store: opened.value, clock };
}

const owner = (
  text: string,
  extra: { external_id?: number; reply_to?: number } = {},
): NewMessage & { kind: "owner-line" } => ({
  kind: "owner-line",
  type: "message",
  from: "owner",
  to: "em",
  text,
  ...extra,
});

test("the same owner text sent 14 times in a minute is one message with one id", () => {
  const { store, clock } = open();
  const ids = new Set<number>();
  for (let i = 0; i < 14; i++) {
    ids.add(store.addMessage(owner("digest text")));
    clock.advance(1_000);
  }
  expect([...ids]).toHaveLength(1);
  expect(store.pendingMessages(["em"]).filter((m) => m.text === "digest text")).toHaveLength(1);
});

test("different text, a different source or the same text after the window each give a new message", () => {
  const { store, clock } = open();
  const first = store.addMessage(owner("one"));
  expect(store.addMessage(owner("two"))).not.toBe(first);
  expect(
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "one",
    }),
  ).not.toBe(first);
  clock.advance(WINDOW_MS + 1);
  expect(store.addMessage(owner("one"))).not.toBe(first);
});

test("the same text with its own transport id is a new message each time", () => {
  const { store } = open();
  const a = store.addMessage(owner("hello", { external_id: 1 }));
  const b = store.addMessage(owner("hello", { external_id: 2 }));
  expect(b).not.toBe(a);
});

test("a reply to a different ask with the same text is delivered", () => {
  const { store } = open();
  const ask1 = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "first?",
  });
  const ask2 = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "second?",
  });
  const r1 = store.addMessage({ ...owner("yes"), reply_to: ask1 });
  const r2 = store.addMessage({ ...owner("yes"), reply_to: ask2 });
  expect(r2).not.toBe(r1);
});
