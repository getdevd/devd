/** A late repeat of an answered ask is stored read and the asker gets the earlier answer again. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(path = join(tempDir(), "d.db")) {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return { s: res.value, path };
}

const ask = (s: Store, text: string, from = "X", to = "Y") =>
  s.addMessage({ kind: "session-ask", type: "ask", from, to, text });
const answer = (s: Store, to: number, text: string) => {
  const a = s.getMessage(to);
  if (a === null) throw new Error("no ask");
  return s.addMessage({
    kind: "session-answer",
    type: "message",
    from: a.to_addr,
    to: a.from_addr,
    text,
    reply_to: to,
  });
};

test("a repeat of an answered ask is stored read and the answer is copied to the asker", () => {
  const { s } = open();
  const a = ask(s, "T");
  const reply = answer(s, a, "yes");
  s.ackMessages([a], ["Y"]);
  s.ackMessages([reply], ["X"]);
  const repeat = ask(s, "T");
  expect(s.getMessage(repeat)?.acked_at).not.toBeNull();
  expect(s.pendingMessages(["Y"])).toEqual([]);
  const unread = s.pendingMessages(["X"]);
  expect(unread.map((m) => [m.from_addr, m.to_addr, m.text, m.reply_to])).toEqual([
    ["Y", "X", "yes", repeat],
  ]);
  s.close();
});

test("a repeat of an unanswered ask is stored unread with no copy", () => {
  const { s } = open();
  ask(s, "T");
  const repeat = ask(s, "T");
  expect(s.getMessage(repeat)?.acked_at).toBeNull();
  expect(s.pendingMessages(["X"])).toEqual([]);
  expect(s.pendingMessages(["Y"]).length).toBe(2);
  s.close();
});

test("only an exact repeat counts", () => {
  const { s } = open();
  answer(s, ask(s, "T"), "yes");
  const others: [string, string, string][] = [
    ["other", "X", "Y"],
    ["T", "Z", "Y"],
    ["T", "X", "W"],
    ["t", "X", "Y"],
    ["T ", "X", "Y"],
  ];
  for (const [text, from, to] of others) {
    const id = ask(s, text, from, to);
    expect(s.getMessage(id)?.acked_at).toBeNull();
  }
  expect(s.pendingMessages(["X"]).map((m) => m.reply_to)).toEqual([1]);
  s.close();
});

test("a mixed batch keeps the answers apart", () => {
  const { s } = open();
  const a1 = ask(s, "one");
  const a2 = ask(s, "two");
  answer(s, a1, "answer one");
  const r1 = ask(s, "one");
  const r2 = ask(s, "two");
  expect(s.getMessage(r1)?.acked_at).not.toBeNull();
  expect(s.getMessage(r2)?.acked_at).toBeNull();
  expect(s.pendingMessages(["X"]).map((m) => [m.text, m.reply_to])).toEqual([
    ["answer one", a1],
    ["answer one", r1],
  ]);
  expect(s.pendingMessages(["Y"]).map((m) => m.id)).toEqual([a1, a2, r2]);
  s.close();
});

test("the answer with the highest id is copied, and a third ask is dropped too", () => {
  const { s } = open();
  const a = ask(s, "T");
  const b = ask(s, "T");
  const c = ask(s, "T");
  answer(s, b, "b first");
  answer(s, c, "c first");
  answer(s, a, "a late");
  answer(s, c, "c latest");
  // seeded asks b and c were stored before any answer, so they are unread asks
  const last = answer(s, a, "highest id");
  expect(last).toBeGreaterThan(0);
  const r1 = ask(s, "T");
  const r2 = ask(s, "T");
  for (const r of [r1, r2]) {
    expect(s.getMessage(r)?.acked_at).not.toBeNull();
    const copy = s.pendingMessages(["X"]).find((m) => m.reply_to === r);
    expect(copy?.text).toBe("highest id");
  }
  s.close();
});

test("the repeat and its copy are one write: a failing copy leaves no repeat", () => {
  const { s, path } = open();
  answer(s, ask(s, "T"), "yes");
  const raw = new Database(path, { strict: true });
  raw.run(
    `CREATE TRIGGER no_copy BEFORE INSERT ON messages WHEN NEW.from_addr = 'Y' AND NEW.reply_to IS NOT NULL
     BEGIN SELECT RAISE(ABORT, 'copy refused'); END`,
  );
  raw.close();
  const before = s.maxMessageId();
  expect(() => ask(s, "T")).toThrow();
  expect(s.maxMessageId()).toBe(before);
  expect(s.messagesOf(["X"]).filter((m) => m.type === "ask").length).toBe(1);
  s.close();
});

test("guard: a repeat of an answered ask is never stored unread", () => {
  const { s } = open();
  answer(s, ask(s, "T"), "yes");
  const repeat = ask(s, "T");
  expect(s.getMessage(repeat)?.acked_at).not.toBeNull();
  s.close();
});

test("unrelated unread messages stay unread", () => {
  const { s } = open();
  const first = ask(s, "T");
  answer(s, first, "yes");
  const other = s.addMessage({
    kind: "session-tell",
    type: "message",
    from: "X",
    to: "Y",
    text: "other",
  });
  const fromZ = s.addMessage({
    kind: "session-tell",
    type: "message",
    from: "Z",
    to: "Y",
    text: "hi",
  });
  const askZ = ask(s, "T", "Z");
  ask(s, "T");
  const ids = s.pendingMessages(["Y"]).map((m) => m.id);
  expect(ids).toEqual([first, other, fromZ, askZ]);
  s.close();
});
