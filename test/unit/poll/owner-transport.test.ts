import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import { readOwnerReplies } from "../../../src/poll/owner-reply.ts";
import { FakeOwnerTransport } from "../../helpers/fake-owner-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Row = { id: string; name: string; role: "em" | "tl" };
const EM: Row = { id: "em1", name: "em", role: "em" };
/** An owner text closes every open ask of its addressee, so each ask of a test has its own asker. */
const emRow = (name: string): Row => ({ id: `${name}-id`, name, role: "em" });
const EM_ROWS: Row[] = [EM, emRow("em2"), emRow("em3")];

/** A store, two live sessions and a fake transport; `tick` is one push stage and one reply stage. */
async function world() {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  mkdirSync(join(dir, "locks"));
  for (const r of EM_ROWS)
    store.insertSession({
      session_id: r.id,
      name: r.name,
      role: r.role,
      card_id: null,
      project: null,
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: clock.now(),
    });
  const transport = new FakeOwnerTransport();
  const warnings: string[] = [];
  const common = {
    store,
    clock,
    config: {},
    env: {},
    transport,
    lockDir: join(dir, "locks"),
    warn: (l: string) => warnings.push(l),
  };
  const tick = async () => {
    await pushOwnerMessages(common);
    await readOwnerReplies(common);
  };
  await tick();
  return {
    store,
    transport,
    warnings,
    tick,
    /** An EM ask; the push rules need its `RELEASE:` tag. */
    ask: (text: string, from = "em") =>
      store.addMessage({
        kind: "session-ask",
        type: "ask",
        from,
        to: "owner",
        text: `RELEASE: ${text}`,
      }),
    delivery: (text: string) => transport.deliveryOf(`RELEASE: ${text}`) ?? -1,
    sentTexts: () => transport.sent.map((s) => s.item.text.replace(/^RELEASE: /, "")),
    /** What a session finds in its inbox: the texts the owner sent it. */
    inbox: (addr: string) =>
      store
        .messagesOf([addr])
        .filter((m) => m.to_addr === addr && m.from_addr === "owner")
        .map((m) => m.text),
    pushes: () => store.eventsOfKind("owner.push").map((e) => e.data),
  };
}

describe("owner transport: push", () => {
  test("a new ask is sent once, its row records the delivery id, and a second tick sends nothing", async () => {
    const w = await world();
    const ask = w.ask("Approve the paid plan?");
    await w.tick();
    expect(w.sentTexts()).toEqual(["Approve the paid plan?"]);
    expect(w.transport.sent[0]?.item.buttons).toBe(true);
    expect(w.pushes()).toEqual([{ message: ask, telegram: w.delivery("Approve the paid plan?") }]);
    await w.tick();
    expect(w.transport.sent).toHaveLength(1);
    expect(w.pushes()).toHaveLength(1);
  });
});

describe("owner transport: reply", () => {
  test("a reply that names a delivery reaches only the session that asked", async () => {
    const w = await world();
    const emAsk = w.ask("EM question?");
    await w.tick();
    const em2Ask = w.ask("Second EM question?", "em2");
    await w.tick();
    const em2Delivery = w.delivery("Second EM question?");
    const emDelivery = w.delivery("EM question?");
    w.transport.post("answer for the second EM", em2Delivery);
    w.transport.post("answer for the EM", emDelivery);
    await w.tick();
    expect(w.inbox("em2")).toEqual(["answer for the second EM"]);
    expect(w.inbox("em")).toEqual(["answer for the EM"]);
    expect(w.store.hasReply(emAsk)).toBe(true);
    expect(w.store.hasReply(em2Ask)).toBe(true);
  });

  test("a reply with an unknown delivery id is stored as a plain owner message, not an answer", async () => {
    const w = await world();
    const ask = w.ask("EM question?");
    await w.tick();
    w.transport.post("who knows", 9999);
    await w.tick();
    expect(w.store.eventsOfKind("owner.reply")).toEqual([]);
    expect(w.store.messagesOf(["em"]).filter((m) => m.reply_to === ask)).toEqual([]);
    const plain = w.store.messagesOf(["em"]).filter((m) => m.text === "who knows");
    expect(plain.map((m) => [m.type, m.reply_to, m.from_addr, m.to_addr])).toEqual([
      ["message", null, "owner", "em"],
    ]);
  });
});

describe("owner transport: reconnect", () => {
  test("each pending ask is sent again once, an answered one is not, and a second reconnect sends nothing", async () => {
    const w = await world();
    w.ask("first pending?");
    w.ask("second pending?", "em2");
    w.ask("answered?", "em3");
    await w.tick();
    w.transport.post("done", w.delivery("answered?"));
    await w.tick();
    expect(w.transport.sent).toHaveLength(3);

    w.transport.disconnect();
    await w.tick();
    expect(w.transport.sent).toHaveLength(3);
    w.transport.reconnect();
    await w.tick();
    await w.tick();
    expect(w.sentTexts().slice(3).sort()).toEqual(["first pending?", "second pending?"]);

    w.transport.disconnect();
    w.transport.reconnect();
    await w.tick();
    await w.tick();
    expect(w.transport.sent).toHaveLength(5);
  });

  test("an ask first sent after the reconnect is not sent again by it", async () => {
    const w = await world();
    w.ask("old?");
    await w.tick();
    w.transport.reconnect();
    await w.tick();
    w.ask("new?", "em2");
    await w.tick();
    await w.tick();
    expect(w.sentTexts().sort()).toEqual(["new?", "old?", "old?"]);
  });

  test("a reply to the sent-again text answers the ask", async () => {
    const w = await world();
    const ask = w.ask("pending?");
    await w.tick();
    w.transport.reconnect();
    await w.tick();
    await w.tick();
    const again = w.transport.sent[1]?.delivery ?? -1;
    w.transport.post("yes", again);
    await w.tick();
    expect(w.store.hasReply(ask)).toBe(true);
    expect(w.inbox("em")).toEqual(["yes"]);
  });

  test("a reply redelivered after a reconnect is stored and delivered once, and the cursor moves past it with it", async () => {
    const w = await world();
    const ask = w.ask("EM question?");
    await w.tick();
    const reply = w.transport.post("approved", w.delivery("EM question?"));
    await w.tick();
    expect(w.inbox("em")).toEqual(["approved"]);
    expect(w.store.newestEventOfKind("owner.reply-offset")?.data.offset).toBe(reply.cursor);

    w.transport.disconnect();
    w.transport.reconnect();
    w.transport.rewindTo(0);
    await w.tick();
    expect(w.inbox("em")).toEqual(["approved"]);
    expect(w.store.eventsOfKind("owner.reply")).toHaveLength(1);
    expect(w.store.hasReply(ask)).toBe(true);
    expect(w.store.newestEventOfKind("owner.reply-offset")?.data.offset).toBe(reply.cursor);
  });

  test("a failure between the answer and the cursor commits neither", async () => {
    const w = await world();
    const ask = w.ask("EM question?");
    await w.tick();
    const reply = w.transport.post("approved", w.delivery("EM question?"));
    const real = w.store.appendEvent.bind(w.store);
    let fail = true;
    w.store.appendEvent = (...args: Parameters<typeof real>) => {
      const [kind, data] = args;
      if (fail && kind === "owner.reply-offset") throw new Error("crash before the cursor");
      return real(kind, data);
    };
    await w.tick();
    expect(w.store.hasReply(ask)).toBe(false);
    expect(w.inbox("em")).toEqual([]);
    expect(w.store.newestEventOfKind("owner.reply-offset")?.data.offset).not.toBe(reply.cursor);
    fail = false;
    w.transport.disconnect();
    w.transport.reconnect();
    await w.tick();
    expect(w.inbox("em")).toEqual(["approved"]);
    expect(w.store.eventsOfKind("owner.reply")).toHaveLength(1);
    expect(w.store.newestEventOfKind("owner.reply-offset")?.data.offset).toBe(reply.cursor);
  });

  test("a plain text that arrives twice is stored once", async () => {
    const w = await world();
    w.transport.post("hello", null);
    await w.tick();
    w.transport.rewindTo(0);
    await w.tick();
    expect(w.inbox("em")).toEqual(["hello"]);
  });
});
