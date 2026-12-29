import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import type { OwnerReplyDeps } from "../../../src/poll/owner-reply.ts";
import { readOwnerReplies } from "../../../src/poll/owner-reply.ts";
import type { OutboxItem, OwnerReply } from "../../../src/poll/owner-transport.ts";
import { reply, ScriptedOwnerTransport } from "../../helpers/scripted-owner-transport.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const press = (updateId: number, ask: number, answer: "Yes" | "No", chatId = "42"): OwnerReply =>
  reply(updateId, {
    text: null,
    replyTo: null,
    press: { ask, answer },
    ...(chatId === "42" ? {} : { foreign: true }),
  });

function world() {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  mkdirSync(join(dir, "locks"));
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "Ship it?",
  });
  const queue: OwnerReply[] = [];
  const transport = new ScriptedOwnerTransport();
  const confirmed: string[] = [];
  const warnings: string[] = [];
  const state = { failAnswer: false };
  const deps: OwnerReplyDeps = {
    store,
    clock,
    config: { owner_push: { transport_url: "http://owner.test" } },
    env: {},
    lockDir: join(dir, "locks"),
    warn: (l: string) => warnings.push(l),
    transport,
  };
  // The transport confirms a press after it is stored: a call for an unstored press throws.
  transport.settled = async (u) => {
    const id = u.id;
    const stored = store.eventsOfKind("owner.reply").some((e) => e.data.update === id);
    if (!stored) throw new Error(`press ${id} confirmed before it was stored`);
    confirmed.push(`q${id}`);
    if (state.failAnswer) throw new Error("down");
  };
  return {
    store,
    ask,
    feed: (...u: OwnerReply[]) => {
      queue.push(...u);
      transport.deliver(...queue);
    },
    transport,
    confirmed,
    warnings,
    state,
    deps,
    dir,
    clock,
    answers: (id = ask) => store.messagesOf(["owner"]).filter((m) => m.reply_to === id),
    offset: () => store.newestEventOfKind("owner.reply-offset")?.data.offset,
  };
}

describe("ask buttons: push", () => {
  async function pushed(answer: boolean) {
    const w = world();
    const bodies: OutboxItem[] = [];
    w.store.insertSession({
      session_id: "em1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: w.clock.now(),
    });
    const run = () =>
      pushOwnerMessages({
        store: w.store,
        clock: w.clock,
        config: { owner_push: { transport_url: "http://owner.test" } },
        env: {},
        transport: sendOnly(async (m) => {
          bodies.push(m);
          return ok(1);
        }),
        lockDir: join(w.dir, "locks"),
        warn: () => {},
      });
    await run();
    bodies.length = 0;
    const id = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "BLOCKED: Go?",
    });
    if (answer) w.store.answerMessage(id, "owner", "Yes");
    await run();
    return { id, asks: bodies.filter((b) => b.text === "BLOCKED: Go?") };
  }

  test("an open ask is pushed with its id for the buttons", async () => {
    const { id, asks } = await pushed(false);
    expect(asks).toMatchObject([{ buttons: true, ask: id }]);
  });

  test("an ask that is already answered has no buttons", async () => {
    const { asks } = await pushed(true);
    expect(asks.every((b) => b.buttons === false && b.ask === undefined)).toBe(true);
  });
});

describe("ask buttons: press", () => {
  test("Yes and No are stored once with the update id, then confirmed", async () => {
    const w = world();
    const second = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em2",
      to: "owner",
      text: "Again?",
    });
    w.feed(press(1, w.ask, "Yes"), press(2, second, "No"));
    await readOwnerReplies(w.deps);
    await readOwnerReplies(w.deps);
    expect(w.answers().map((m) => m.text)).toEqual(["Yes"]);
    expect(w.answers(second).map((m) => m.text)).toEqual(["No"]);
    expect(w.confirmed).toEqual(["q1", "q2"]);
    expect(w.offset()).toBe(3);
    expect(w.store.eventsOfKind("owner.reply").map((e) => [e.data.update, e.data.ask])).toEqual([
      [1, w.ask],
      [2, second],
    ]);
  });

  test("a second press, a press on an answered ask and a press from another chat store nothing", async () => {
    const w = world();
    w.feed(press(1, w.ask, "Yes"), press(2, w.ask, "No"), press(3, w.ask, "No", "99"));
    await readOwnerReplies(w.deps);
    expect(w.answers().map((m) => m.text)).toEqual(["Yes"]);
    expect(w.confirmed).toEqual(["q1"]);
    expect(w.offset()).toBe(4);
    const other = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em3",
      to: "owner",
      text: "O?",
    });
    w.feed(press(4, other, "Yes", "99"));
    await readOwnerReplies(w.deps);
    expect(w.answers(other)).toEqual([]);
    expect(w.offset()).toBe(5);
  });

  test("an unknown ask does not stop the next update of the batch", async () => {
    const w = world();
    w.feed(press(1, 9999, "Yes"), press(2, w.ask, "No"));
    await readOwnerReplies(w.deps);
    expect(w.answers().map((m) => m.text)).toEqual(["No"]);
    expect(w.offset()).toBe(3);
  });

  test("a store failure keeps the offset and the next pass stores the answer once", async () => {
    const w = world();
    const real = w.store.answerOwnerAsk.bind(w.store);
    let fail = true;
    w.store.answerOwnerAsk = (...a) => {
      if (fail) throw new Error("locked");
      return real(...a);
    };
    const later = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em2",
      to: "owner",
      text: "L?",
    });
    w.feed(press(1, w.ask, "Yes"), press(2, later, "No"));
    await readOwnerReplies(w.deps);
    expect(w.answers()).toEqual([]);
    expect(w.answers(later)).toEqual([]);
    expect(w.offset()).toBeUndefined();
    expect(w.confirmed).toEqual([]);
    fail = false;
    await readOwnerReplies(w.deps);
    expect(w.answers().map((m) => m.text)).toEqual(["Yes"]);
    expect(w.answers(later).map((m) => m.text)).toEqual(["No"]);
    expect(w.offset()).toBe(3);
  });

  test("a rejected answerCallbackQuery leaves the answer stored and later updates handled", async () => {
    const w = world();
    w.state.failAnswer = true;
    const later = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em2",
      to: "owner",
      text: "L?",
    });
    w.feed(press(1, w.ask, "Yes"), press(2, later, "No"));
    await readOwnerReplies(w.deps);
    expect(w.answers().map((m) => m.text)).toEqual(["Yes"]);
    expect(w.answers(later).map((m) => m.text)).toEqual(["No"]);
    expect(w.confirmed).toEqual(["q1", "q2"]);
    expect(w.offset()).toBe(3);
  });

  test("a failed answer result only warns", async () => {
    const w = world();
    w.transport.settled = async (_u, _outcome, context) => context.warn("answer to press", "nope");
    w.feed(press(1, w.ask, "Yes"));
    await readOwnerReplies(w.deps);
    expect(w.answers()).toHaveLength(1);
    expect(w.warnings.some((l) => l.includes("nope"))).toBe(true);
  });
});
