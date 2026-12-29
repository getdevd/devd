import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ownerPushesFold } from "../../../src/core/folds/owner-pushes.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import { readOwnerReplies } from "../../../src/poll/owner-reply.ts";
import type { OutboxItem } from "../../../src/poll/owner-transport.ts";
import { reply, ScriptedOwnerTransport } from "../../helpers/scripted-owner-transport.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;

/**
 * A store that holds rows written before the Telegram adapter left: an `owner.push` row with a
 * `telegram` key, and an `owner.text` row with `telegram_message_id` and `channel: "telegram"`.
 */
function world() {
  const dir = tempDir();
  mkdirSync(join(dir, "locks"));
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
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
    started_at: START,
  });
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em1",
    to: "owner",
    text: "BLOCKED: go?",
  });
  store.appendEvent("owner.push", { message: ask, telegram: 900 });
  const text = store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "em",
    text: "hello",
  });
  store.ackMessages([text], ["em"]);
  store.appendEvent("owner.text", {
    update: 5,
    message: text,
    telegram_message_id: 777,
    channel: "telegram",
  });
  const transport = new ScriptedOwnerTransport();
  const deps = {
    store,
    clock,
    config: { owner_push: { transport_url: "http://owner.test" } },
    env: {},
    lockDir: join(dir, "locks"),
    warn: () => {},
  };
  return { store, clock, ask, text, transport, deps };
}

describe("rows that name Telegram stay readable", () => {
  test("the fold maps the old delivery id to its ask and back", () => {
    const w = world();
    const fold = w.store.fold(ownerPushesFold);
    expect(fold.askOfTelegram.get(900)).toBe(w.ask);
    expect(fold.telegramOfAsk.get(w.ask)).toBe(900);
  });

  test("an owner reply that names the old delivery id answers the ask", async () => {
    const w = world();
    w.transport.deliver(reply(10, { replyTo: 900, text: "yes, go" }));
    await readOwnerReplies({ ...w.deps, transport: w.transport });
    const answers = w.store.messagesOf(["owner"]).filter((m) => m.reply_to === w.ask);
    expect(answers.map((m) => m.text)).toEqual(["yes, go"]);
  });

  test("an EM tell that answers an old owner text is sent as a reply to its old delivery id", async () => {
    const w = world();
    const sent: OutboxItem[] = [];
    const deps = {
      ...w.deps,
      transport: sendOnly(async (m) => {
        sent.push(m);
        return ok(1);
      }),
    };
    await pushOwnerMessages(deps);
    w.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "em",
      to: "owner",
      text: "BLOCKED: thanks",
      reply_to: w.text,
    });
    await pushOwnerMessages(deps);
    expect(sent.map((s) => [s.text, s.replyTo])).toEqual([["BLOCKED: thanks", 777]]);
  });

  test("a due reminder for an old push is sent as a reply to the old delivery id", async () => {
    const w = world();
    w.store.insertSession({
      session_id: "e1",
      name: "e1",
      role: "engineer",
      card_id: "A-1",
      project: null,
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: START,
    });
    w.store.recordSessionExit("e1", "blocked");
    const old = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em1",
      to: "owner",
      text: "BLOCKED: A-1 needs a key",
    });
    w.store.appendEvent("owner.push", { message: old, telegram: 901 });
    const sent: OutboxItem[] = [];
    const deps = {
      ...w.deps,
      transport: sendOnly(async (m) => {
        sent.push(m);
        return ok(1);
      }),
    };
    await pushOwnerMessages(deps);
    expect(sent).toEqual([]);
    w.clock.advance(3 * 60 * 60_000);
    await pushOwnerMessages(deps);
    expect(sent.map((s) => [s.text, s.replyTo])).toEqual([
      ["still blocked, 3h: BLOCKED: go?", 900],
      ["still blocked, 3h: BLOCKED: A-1 needs a key", 901],
    ]);
  });

  test("a new owner text is stored with the old storage names", async () => {
    const w = world();
    w.transport.deliver(reply(11, { replyTo: null, text: "plain", messageId: 31 }));
    await readOwnerReplies({ ...w.deps, transport: w.transport });
    const rows = w.store.eventsOfKind("owner.text").filter((e) => e.data.update === 11);
    expect(rows.map((e) => [e.data.telegram_message_id, e.data.channel])).toEqual([
      [31, "telegram"],
    ]);
  });
});
