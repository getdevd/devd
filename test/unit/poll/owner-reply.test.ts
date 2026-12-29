import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { OwnerReplyDeps } from "../../../src/poll/owner-reply.ts";
import type { OwnerReply } from "../../../src/poll/owner-transport.ts";
import { reply, ScriptedOwnerTransport } from "../../helpers/scripted-owner-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function readReplies(deps: OwnerReplyDeps): Promise<void> {
  const mod = await import("../../../src/poll/owner-reply.ts").catch(() => null);
  expect(mod?.readOwnerReplies).toBeDefined();
  if (mod === null) throw new Error("unreachable");
  await mod.readOwnerReplies(deps);
}

/** A reply in the chat of the owner; `chatId` other than "42" makes it a foreign one. */
const update = (id: number, over: Partial<OwnerReply> & { chatId?: string } = {}): OwnerReply => {
  const { chatId = "42", ...rest } = over;
  return reply(id, { ...rest, ...(chatId === "42" ? {} : { foreign: true }) });
};

function world() {
  const home = tempDir();
  mkdirSync(join(home, "locks"));
  const opened = Store.open(join(home, "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "Ship it?",
  });
  store.appendEvent("owner.push", { message: ask, telegram: 900 });
  const transport = new ScriptedOwnerTransport();
  const sent = transport.sent;
  const warnings: string[] = [];
  const offsets = transport.offsets;
  const deps: OwnerReplyDeps = {
    store,
    clock: new FakeClock(1_800_000_000_000),
    config: { owner_push: { transport_url: "http://owner.test" } },
    env: {},
    lockDir: join(home, "locks"),
    warn: (l) => warnings.push(l),
    transport,
  };
  return {
    dbPath: join(home, "devd.db"),
    store,
    ask,
    sent,
    warnings,
    offsets,
    deps,
    transport,
    deliver: (...u: OwnerReply[]) => transport.deliver(...u),
    answers: () => store.messagesOf(["owner"]).filter((m) => m.reply_to !== null),
    fromOwner: () => store.messagesOf(["owner"]).filter((m) => m.from_addr === "owner"),
    offset: () => store.newestEventOfKind("owner.reply-offset")?.data.offset,
  };
}

describe("readOwnerReplies", () => {
  test("a native reply answers the ask it was pushed for and no other", async () => {
    const w = world();
    const other = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "Other?",
    });
    w.store.appendEvent("owner.push", { message: other, telegram: 901 });
    w.deliver(update(1, { replyTo: 901 }));
    await readReplies(w.deps);
    expect(w.answers()).toHaveLength(1);
    expect(w.answers()[0]).toMatchObject({
      type: "message",
      reply_to: other,
      from_addr: "owner",
      to_addr: "em",
      text: "yes, go",
    });
    expect(w.answers().filter((m) => m.reply_to === w.ask)).toEqual([]);
    expect(w.sent).toEqual([]);
  });

  test("a text with no reply target is stored as a plain message to the EM", async () => {
    const w = world();
    w.deliver(update(1, { replyTo: null, text: "hello" }));
    await readReplies(w.deps);
    expect(w.fromOwner()).toHaveLength(1);
    expect(w.fromOwner()[0]).toMatchObject({
      type: "message",
      from_addr: "owner",
      to_addr: "em",
      reply_to: null,
      text: "hello",
    });
    expect(w.sent).toEqual([]);
  });

  test("a reply to a message that no ask was pushed as is a plain message", async () => {
    const w = world();
    w.deliver(update(1, { replyTo: 123, text: "ok" }));
    await readReplies(w.deps);
    expect(w.fromOwner()).toHaveLength(1);
    expect(w.fromOwner()[0]).toMatchObject({ reply_to: null, text: "ok", to_addr: "em" });
    expect(w.sent).toEqual([]);
  });

  test("a second text for an answered ask is a plain message", async () => {
    const w = world();
    w.deliver(update(1));
    await readReplies(w.deps);
    w.deliver(update(2));
    await readReplies(w.deps);
    expect(w.fromOwner().map((m) => [m.reply_to, m.text])).toEqual([
      [w.ask, "yes, go"],
      [null, "yes, go"],
    ]);
    expect(w.store.eventsOfKind("owner.reply")).toHaveLength(1);
    expect(w.sent).toEqual([]);
  });

  test("other chats and blank texts store nothing but move the offset", async () => {
    const w = world();
    w.deliver(update(1, { chatId: "99", replyTo: null, text: "hello" }));
    await readReplies(w.deps);
    expect(w.fromOwner()).toEqual([]);
    expect(w.offset()).toBe(2);
    w.deliver(update(5, { replyTo: null, text: " " }));
    await readReplies(w.deps);
    expect(w.fromOwner()).toEqual([]);
    expect(w.offset()).toBe(6);
    expect(w.sent).toEqual([]);
  });

  test("the same update twice stores a plain text once; new updates store again", async () => {
    const w = world();
    w.deliver(update(1, { replyTo: null, text: "hello" }));
    await readReplies(w.deps);
    w.store.appendEvent("owner.reply-offset", { offset: 0 });
    await readReplies(w.deps);
    expect(w.fromOwner()).toHaveLength(1);
    expect(w.store.eventsOfKind("owner.text").map((e) => e.data.update)).toEqual([1]);
    w.deliver(
      update(3, { replyTo: null, text: "hello" }),
      update(4, { replyTo: null, text: "hello" }),
    );
    await readReplies(w.deps);
    expect(w.fromOwner()).toHaveLength(3);
    expect(w.store.eventsOfKind("owner.text").map((e) => e.data.update)).toEqual([1, 3, 4]);
  });

  test("a native reply delivered twice answers the ask once and stores no plain text", async () => {
    const w = world();
    w.deliver(update(1));
    await readReplies(w.deps);
    w.store.appendEvent("owner.reply-offset", { offset: 0 });
    await readReplies(w.deps);
    expect(w.fromOwner()).toHaveLength(1);
    expect(w.store.eventsOfKind("owner.reply")).toHaveLength(1);
    expect(w.store.eventsOfKind("owner.text")).toEqual([]);
  });

  test("updates in one call are stored in order and the offset moves past the last", async () => {
    const w = world();
    w.deliver(update(2, { replyTo: null, text: "two" }), update(1, { replyTo: null, text: "one" }));
    await readReplies(w.deps);
    expect(w.fromOwner().map((m) => m.text)).toEqual(["one", "two"]);
    expect(w.offset()).toBe(3);
  });

  test("it uses getUpdates with the stored offset and no other input", async () => {
    const w = world();
    w.deliver(update(7, { text: "  " }));
    await readReplies(w.deps);
    await readReplies(w.deps);
    expect(w.offsets).toEqual([0, 8]);
  });

  test("a read that fails is a warning and stores nothing", async () => {
    const w = world();
    w.transport.failReceive = "answered status 500";
    await readReplies(w.deps);
    expect(w.warnings).toEqual(["owner reply: answered status 500"]);
    expect(w.fromOwner()).toEqual([]);
  });

  test("a button press answers the ask like a typed reply, once", async () => {
    const w = world();
    w.deliver(update(1, { text: "Yes", replyTo: 900 }));
    await readReplies(w.deps);
    expect(w.fromOwner().map((m) => [m.reply_to, m.text])).toEqual([[w.ask, "Yes"]]);
    expect(w.store.eventsOfKind("owner.reply")).toHaveLength(1);
    expect(w.sent).toEqual([]);
    w.deliver(update(2, { text: "No", replyTo: 900 }));
    await readReplies(w.deps);
    expect(w.fromOwner().map((m) => [m.reply_to, m.text])).toEqual([
      [w.ask, "Yes"],
      [null, "No"],
    ]);
    expect(w.store.eventsOfKind("owner.reply")).toHaveLength(1);
  });

  test("a press from another chat stores nothing and moves the offset", async () => {
    const w = world();
    w.deliver(update(3, { chatId: "99", text: "Yes", replyTo: 900 }));
    await readReplies(w.deps);
    expect(w.fromOwner()).toEqual([]);
    expect(w.offset()).toBe(4);
  });
});

describe("the wake and the reaction", () => {
  /** What a second connection to the database sees: the owner's stored rows. */
  function committed(dbPath: string) {
    const opened = Store.open(dbPath, new FakeClock(1_800_000_000_000));
    if (!opened.ok) throw new Error("store");
    try {
      const mine = opened.value.messagesOf(["owner"]);
      return {
        plain: mine.filter((m) => m.from_addr === "owner" && m.reply_to === null).length,
        answers: mine.filter((m) => m.reply_to !== null).length,
        events: opened.value.eventsOfKind("owner.text").length,
      };
    } finally {
      opened.value.close();
    }
  }

  /** A world whose recovery and reaction calls are recorded with what was committed at each call. */
  function wired(over: Partial<OwnerReplyDeps> = {}) {
    const w = world();
    const woken: string[] = [];
    const seenAtWake: ReturnType<typeof committed>[] = [];
    const seenAtReact: ReturnType<typeof committed>[] = [];
    const reacted: { messageId: number | undefined }[] = [];
    const deps: OwnerReplyDeps = {
      ...w.deps,
      recoverEm: async (to) => {
        seenAtWake.push(committed(w.dbPath));
        woken.push(to);
      },
      ...over,
    };
    w.transport.seen = async ({ messageId }) => {
      seenAtReact.push(committed(w.dbPath));
      reacted.push({ messageId });
      return ok(undefined);
    };
    return { ...w, deps, woken, reacted, seenAtWake, seenAtReact };
  }
  const plain = (id: number, messageId: number): OwnerReply =>
    update(id, { replyTo: null, text: "hello", messageId });
  const press = (id: number, ask: number): OwnerReply =>
    update(id, { text: null, replyTo: null, press: { ask, answer: "Yes" } });

  test("a plain text stores one message and wakes the EM once", async () => {
    const w = wired();
    w.deliver(plain(1, 500));
    await readReplies(w.deps);
    expect(w.fromOwner()).toHaveLength(1);
    expect(w.woken).toEqual(["em"]);
    expect(w.seenAtWake).toEqual([{ plain: 1, answers: 0, events: 1 }]);
    expect(w.seenAtReact).toEqual([{ plain: 1, answers: 0, events: 1 }]);
  });

  test("a stored press and a stored native reply wake once; an unknown or answered press does not", async () => {
    const w = wired();
    w.deliver(press(1, w.ask));
    await readReplies(w.deps);
    expect(w.woken).toEqual(["em"]);
    expect(w.seenAtWake).toEqual([{ plain: 0, answers: 1, events: 0 }]);
    w.deliver(press(2, w.ask), press(3, 99_999));
    await readReplies(w.deps);
    expect(w.woken).toEqual(["em"]);
    const w2 = wired();
    w2.deliver(update(1));
    await readReplies(w2.deps);
    expect(w2.woken).toEqual(["em"]);
    expect(w2.seenAtWake).toEqual([{ plain: 0, answers: 1, events: 0 }]);
  });

  test("the owner.text event holds the stored id and the Telegram message id, once per update", async () => {
    const w = wired();
    w.deliver(plain(1, 500));
    await readReplies(w.deps);
    const [event, ...rest] = w.store.eventsOfKind("owner.text");
    expect(rest).toEqual([]);
    expect(event?.data).toMatchObject({
      message: w.fromOwner()[0]?.id,
      telegram_message_id: 500,
      channel: "telegram",
    });
    w.store.appendEvent("owner.reply-offset", { offset: 0 });
    await readReplies(w.deps);
    expect(w.fromOwner()).toHaveLength(1);
    expect(w.store.eventsOfKind("owner.text")).toHaveLength(1);
  });

  test("a plain text gets one eyes reaction; an answer and a press get none", async () => {
    const w = wired();
    w.deliver(plain(1, 500));
    await readReplies(w.deps);
    expect(w.reacted).toEqual([{ messageId: 500 }]);
    const answered = wired();
    answered.deliver(update(1, { messageId: 7 }));
    await readReplies(answered.deps);
    expect(answered.answers()).toHaveLength(1);
    expect(answered.reacted).toEqual([]);
    const pressed = wired();
    pressed.deliver(press(1, pressed.ask));
    await readReplies(pressed.deps);
    expect(pressed.answers()).toHaveLength(1);
    expect(pressed.woken).toEqual(["em"]);
    expect(pressed.reacted).toEqual([]);
  });

  test("a failing reaction warns and keeps the message, the event and the wake", async () => {
    for (const react of [
      async () => err("react request failed"),
      async (): Promise<never> => {
        throw new Error("boom");
      },
    ]) {
      const w = wired();
      w.transport.seen = react;
      w.deliver(plain(1, 500));
      await readReplies(w.deps);
      expect(w.warnings).toHaveLength(1);
      expect(w.fromOwner()).toHaveLength(1);
      expect(w.store.eventsOfKind("owner.text")).toHaveLength(1);
      expect(w.woken).toEqual(["em"]);
    }
  });

  type Patchable = Pick<Store, "addMessage" | "appendEvent">;

  /** Makes the first stored message, or the first owner.text event, throw; a message throws after it ran. */
  function failOnce(store: Store, what: "message" | "event") {
    const target: Patchable = store;
    const message = store.addMessage.bind(store);
    const event = store.appendEvent.bind(store);
    let armed = true;
    if (what === "message")
      target.addMessage = (...a: Parameters<Store["addMessage"]>) => {
        const id = message(...a);
        if (!armed) return id;
        armed = false;
        throw new Error("injected");
      };
    else
      target.appendEvent = (...a: Parameters<Store["appendEvent"]>) => {
        if (a[0] !== "owner.text" || !armed) return event(...a);
        armed = false;
        throw new Error("injected");
      };
  }

  const failures: { label: string; what: "message" | "event" }[] = [
    { label: "after the message is stored", what: "message" },
    { label: "during the owner.text append", what: "event" },
  ];

  for (const { label, what } of failures) {
    test(`a failure ${label} keeps the offset, and the retry ends with one message, one event and one wake`, async () => {
      const w = wired();
      failOnce(w.store, what);
      w.deliver(plain(1, 500));
      await readReplies(w.deps);
      expect(w.offset()).toBeUndefined();
      expect(w.fromOwner()).toEqual([]);
      expect(w.woken).toEqual([]);
      expect(w.warnings).toHaveLength(1);
      await readReplies(w.deps);
      expect(w.fromOwner()).toHaveLength(1);
      expect(w.store.eventsOfKind("owner.text")).toHaveLength(1);
      expect(w.woken).toEqual(["em"]);
      expect(w.offset()).toBe(2);
    });
  }

  test("a failure inside recoverEm moves the offset, keeps the message and event, and the loop goes on", async () => {
    const seen: string[] = [];
    const w = wired({
      recoverEm: async () => {
        seen.push("call");
        if (seen.length === 1) throw new Error("no wake");
      },
    });
    w.deliver(plain(1, 500), plain(2, 501));
    await readReplies(w.deps);
    expect(w.offset()).toBe(3);
    expect(w.fromOwner()).toHaveLength(2);
    expect(w.store.eventsOfKind("owner.text")).toHaveLength(2);
    expect(w.warnings.filter((l) => l.includes("no wake"))).toHaveLength(1);
    expect(seen).toHaveLength(2);
  });
});
