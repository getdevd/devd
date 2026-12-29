import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const load = async () => {
  const mod = await import("../../../src/poll/owner-push.ts");
  expect(mod.blockerState).toBeDefined();
  expect(mod.targetOf).toBeDefined();
  return mod;
};

const sess = (id: string, role: NewSession["role"], card: string | null): NewSession => ({
  session_id: id,
  name: id,
  role,
  card_id: card,
  project: null,
  machine: "local",
  runtime: "claude",
  handle: "h",
  cwd: "/x",
  status: "running",
  started_at: 1_800_000_000_000,
});

function world() {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const path = join(dir, "devd.db");
  const open = () => {
    const o = Store.open(path, clock);
    if (!o.ok) throw new Error(o.error.kind);
    return o.value;
  };
  const store = open();
  const file = join(dir, "push.json");
  writeFileSync(file, JSON.stringify({ token: "t", chat_id: "c" }));
  mkdirSync(join(dir, "locks"));
  store.insertSession(sess("em1", "em", null));
  const sent: { text: string; replyTo?: number }[] = [];
  const depsFor = (s: Store) => ({
    store: s,
    clock,
    config: { owner_push: { transport_url: "http://owner.test" } },
    env: {},
    transport: sendOnly(async ({ text, replyTo }: { text: string; replyTo?: number }) => {
      sent.push(replyTo === undefined ? { text } : { text, replyTo });
      return ok(900 + sent.length);
    }),
    lockDir: join(dir, "locks"),
    warn: () => {},
  });
  const ask = (text: string) =>
    store.addMessage({ kind: "session-ask", type: "ask", from: "em1", to: "owner", text });
  const tell = (text: string) =>
    store.addMessage({ kind: "session-tell", type: "message", from: "em1", to: "owner", text });
  const answer = () =>
    store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em1",
      text: "ok",
    });
  const row = (id: number) => {
    const m = store.getMessage(id);
    if (m === null) throw new Error("no message");
    return m;
  };
  return { store, open, depsFor, sent, ask, tell, answer, row };
}

describe("blocker state", () => {
  test("an answered ask is cleared, an unanswered one with a blocked session is open", async () => {
    const { blockerState } = await load();
    const w = world();
    w.store.insertSession(sess("e1", "engineer", "A-1"));
    w.store.recordSessionExit("e1", "blocked");
    const id = w.ask("BLOCKED: A-1 needs a key");
    expect(blockerState(w.store, w.row(id))).toBe("open");
    w.answer();
    expect(blockerState(w.store, w.row(id))).toBe("cleared");
  });

  test("a card with no blocked session, or no session, is cleared", async () => {
    const { blockerState } = await load();
    const w = world();
    w.store.insertSession(sess("e1", "engineer", "A-1"));
    expect(blockerState(w.store, w.row(w.ask("BLOCKED: A-1 x")))).toBe("cleared");
    expect(blockerState(w.store, w.row(w.ask("BLOCKED: B-2 x")))).toBe("cleared");
  });

  test("no card id or an unparseable one is open until answered", async () => {
    const { blockerState } = await load();
    const w = world();
    const a = w.ask("BLOCKED: no card here");
    const b = w.ask("BLOCKED: card a-1x?");
    expect(blockerState(w.store, w.row(a))).toBe("open");
    expect(blockerState(w.store, w.row(b))).toBe("open");
    w.answer();
    expect(blockerState(w.store, w.row(a))).toBe("cleared");
    expect(blockerState(w.store, w.row(b))).toBe("cleared");
  });

  test("a card with one blocked and one other session is open", async () => {
    const { blockerState } = await load();
    const w = world();
    w.store.insertSession(sess("e1", "engineer", "A-1"));
    w.store.recordSessionExit("e1", "blocked");
    w.store.insertSession(sess("e2", "engineer", "A-1"));
    expect(blockerState(w.store, w.row(w.ask("BLOCKED: A-1 x")))).toBe("open");
  });
});

describe("cleared note", () => {
  test("is sent once under the original push, not again on a fresh handle", async () => {
    const { pushOwnerMessages } = await import("../../../src/poll/owner-push.ts");
    const w = world();
    w.store.insertSession(sess("e1", "engineer", "A-1"));
    w.store.recordSessionExit("e1", "blocked");
    await pushOwnerMessages(w.depsFor(w.store));
    w.ask("BLOCKED: A-1 needs a key\nmore");
    await pushOwnerMessages(w.depsFor(w.store));
    expect(w.sent).toEqual([{ text: "BLOCKED: A-1 needs a key\nmore" }]);
    w.answer();
    await pushOwnerMessages(w.depsFor(w.store));
    expect(w.sent.slice(1)).toEqual([{ text: "cleared: BLOCKED: A-1 needs a key", replyTo: 901 }]);
    await pushOwnerMessages(w.depsFor(w.open()));
    expect(w.sent).toHaveLength(2);
  });
});

describe("thread target", () => {
  const text = (w: ReturnType<typeof world>, tg: number) => {
    const id = w.store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "hi",
      external_id: tg,
    });
    w.store.ackMessages([id], ["em"]);
    w.store.appendEvent("owner.text", { update: id, message: id, telegram_message_id: tg });
    return id;
  };
  const push = (w: ReturnType<typeof world>, id: number, target?: number) =>
    w.store.appendEvent("owner.push", {
      message: id,
      telegram: 500 + id,
      ...(target ? { target } : {}),
    });

  test("the newer read text beats an old unanswered ask; claimed ones are skipped", async () => {
    const { targetOf } = await load();
    const w = world();
    const ask = w.ask("BLOCKED: A-1 x");
    push(w, ask);
    const t1 = text(w, 11);
    const t2 = text(w, 12);
    const em = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em1",
      to: "owner",
      text: "SUMMARY: x",
    });
    expect(targetOf(w.store, w.row(em))?.message).toBe(t2);
    push(w, em, t2);
    const em2 = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em1",
      to: "owner",
      text: "SUMMARY: y",
    });
    expect(targetOf(w.store, w.row(em2))?.message).toBe(t1);
  });

  test("an answered ask is never returned", async () => {
    const { targetOf } = await load();
    const w = world();
    const ask = w.ask("BLOCKED: needs a key");
    push(w, ask);
    const before = w.tell("BLOCKED: more");
    expect(targetOf(w.store, w.row(before))?.message).toBe(ask);
    w.answer();
    const after = w.tell("BLOCKED: again");
    expect(targetOf(w.store, w.row(after))).toBeNull();
  });

  test("an acked but unanswered ask is never returned", async () => {
    const { targetOf } = await load();
    const w = world();
    const b = w.ask("BLOCKED: needs a key");
    push(w, b);
    const em = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em1",
      to: "owner",
      text: "BLOCKED: x",
    });
    expect(targetOf(w.store, w.row(em))?.message).toBe(b);
    w.store.ackMessages([b], ["owner"]);
    expect(targetOf(w.store, w.row(em))).toBeNull();
  });

  test("a push about another card is not threaded under an open ask, with no read text", async () => {
    const { targetOf } = await load();
    const w = world();
    w.store.insertSession(sess("e1", "engineer", "A-1"));
    w.store.recordSessionExit("e1", "blocked");
    const ask = w.ask("BLOCKED: A-1 needs a key");
    push(w, ask);
    const other = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em1",
      to: "owner",
      text: "SUMMARY: B-2 done",
    });
    expect(targetOf(w.store, w.row(other))).toBeNull();
    const same = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em1",
      to: "owner",
      text: "BLOCKED: A-1 more",
    });
    expect(targetOf(w.store, w.row(same))?.message).toBe(ask);
  });

  test("a cardless SUMMARY push is not threaded under a cardless open ask", async () => {
    const { targetOf } = await load();
    const w = world();
    const ask = w.ask("BLOCKED: needs a key");
    push(w, ask);
    const sum = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em1",
      to: "owner",
      text: "SUMMARY: all quiet",
    });
    expect(targetOf(w.store, w.row(sum))).toBeNull();
    const more = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em1",
      to: "owner",
      text: "BLOCKED: more",
    });
    expect(targetOf(w.store, w.row(more))?.message).toBe(ask);
  });

  test("a cleared BLOCKED ask is no target when no read text exists", async () => {
    const { targetOf } = await load();
    const w = world();
    w.store.insertSession(sess("e1", "engineer", "B-2"));
    w.store.recordSessionExit("e1", "blocked");
    const open = w.ask("BLOCKED: B-2 old");
    push(w, open);
    const same = w.tell("BLOCKED: B-2 more");
    expect(targetOf(w.store, w.row(same))?.message).toBe(open);
    const cleared = w.ask("BLOCKED: C-3 old");
    push(w, cleared);
    const other = w.tell("BLOCKED: C-3 more");
    expect(targetOf(w.store, w.row(other))).toBeNull();
  });

  test("an unrelated push is not threaded under an old open ask", async () => {
    const { pushOwnerMessages } = await import("../../../src/poll/owner-push.ts");
    const w = world();
    w.store.insertSession(sess("e1", "engineer", "A-1"));
    w.store.recordSessionExit("e1", "blocked");
    await pushOwnerMessages(w.depsFor(w.store));
    w.ask("BLOCKED: A-1 x");
    await pushOwnerMessages(w.depsFor(w.store));
    const t = text(w, 77);
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em1",
      to: "owner",
      text: "SUMMARY: other",
    });
    await pushOwnerMessages(w.depsFor(w.store));
    expect(w.sent[1]).toEqual({ text: "SUMMARY: other", replyTo: 77 });
    expect(t).toBeGreaterThan(0);
  });
});
