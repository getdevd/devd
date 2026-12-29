import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { pushedAsks } from "../../../src/poll/owner-push.ts";
import { openAsks } from "../../../src/poll/owner-reply.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const NOW = 1_800_000_000_000;

function world() {
  const path = join(tempDir(), "devd.db");
  const clock = new FakeClock(NOW);
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { store: opened.value, clock, db: new Database(path, { strict: true }) };
}

describe("asks by recipient keep their results", () => {
  test("the unanswered-ask alert", () => {
    const { store, clock, db } = world();
    let n = 0;
    const ask = (_from: string, text: string, extra: { escalated_from?: number } = {}) =>
      store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: _from === "poll" ? "poll" : _from.startsWith("tl:esc") ? _from : `tl:${++n}`,
        to: "em",
        text,
        ...extra,
      });
    ask("tl:p", "old unanswered");
    ask("poll", "from poll");
    const answered = ask("tl:p", "answered");
    store.answerMessage(answered, "em", "ok");
    const closed = ask("tl:p", "closed");
    db.query("UPDATE messages SET closed_at = $at WHERE id = $id").run({ at: NOW, id: closed });
    const suppressed = ask("tl:p", "recently alerted");
    db.query("INSERT INTO unanswered_ask_alerts (ask_id, sent_at) VALUES ($id, $at)").run({
      id: suppressed,
      at: NOW + 8 * MIN,
    });
    const parent = ask("tl:esc", "escalated parent");
    const copy = ask("tl:esc", "escalated copy", { escalated_from: parent });
    store.answerMessage(copy, "em", "answer the copy");
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "owner",
      text: "other recipient",
    });
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "plain tell",
    });
    clock.advance(10 * MIN);
    ask("tl:p", "young ask");
    clock.advance(2 * MIN);
    const ids = store.remindUnansweredEm(5);
    const texts = store
      .messagesOf(["em"])
      .filter((m) => m.from_addr === "poll" && m.type === "message")
      .map((m) => m.text);
    const alerts = db
      .query("SELECT ask_id, sent_at FROM unanswered_ask_alerts ORDER BY ask_id")
      .all();
    expect(ids).toEqual([13]);
    expect(texts).toEqual([
      "unanswered: 1 requests need an answer. Recent request IDs: 1. Full originals (filter IDs before display): devd messages em --json",
    ]);
    expect(alerts).toEqual([
      { ask_id: 1, sent_at: 1_800_000_720_000 },
      { ask_id: 6, sent_at: 1_800_000_480_000 },
    ]);
  });

  test("pushedAsks", () => {
    const { store, db } = world();
    const open = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "a",
    });
    const answered = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "b",
    });
    store.answerMessage(answered, "owner", "yes");
    const closed = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "owner",
      text: "c",
    });
    db.query("UPDATE messages SET closed_at = 1 WHERE id = $id").run({ id: closed });
    const plain = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: "owner",
      text: "d",
    });
    const other = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "owner",
      to: "em",
      text: "e",
    });
    store.appendEvent("owner.push", { message: open, telegram: 11 });
    store.appendEvent("owner.push", { message: answered });
    store.appendEvent("owner.push", { message: closed, telegram: 13 });
    store.appendEvent("owner.push", { message: open, telegram: 14 });
    store.appendEvent("owner.push", { message: plain, telegram: 15 });
    store.appendEvent("owner.push", { message: other, telegram: 16 });
    store.appendEvent("owner.push", { message: 9999, telegram: 17 });
    expect(pushedAsks(store)).toEqual([
      { message: 1, telegram: 11 },
      { message: 2, telegram: undefined },
      { message: 4, telegram: 13 },
      { message: 1, telegram: 14 },
    ]);
  });

  test("openAsks", () => {
    const { store } = world();
    store.addMessage({ kind: "session-ask", type: "ask", from: "em", to: "owner", text: "open" });
    const answered = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "owner",
      text: "answered",
    });
    store.answerMessage(answered, "owner", "yes");
    store.addMessage({ kind: "session-ask", type: "ask", from: "tl:p", to: "em", text: "other" });
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "owner",
      text: "plain",
    });
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:q",
      to: "owner",
      text: "open 2",
    });
    expect(openAsks(store)).toEqual([
      {
        id: 1,
        type: "ask",
        from_addr: "em",
        to_addr: "owner",
        text: "open",
        reply_to: null,
        created_at: 1_800_000_000_000,
        acked_at: null,
        owner_prompt_id: null,
        card_id: null,
        closed_at: null,
        close_reason: null,
        escalated_from: null,
        urgency: "high",
        message_kind: "session-ask",
      },
      {
        id: 6,
        type: "ask",
        from_addr: "tl:q",
        to_addr: "owner",
        text: "open 2",
        reply_to: null,
        created_at: 1_800_000_000_000,
        acked_at: null,
        owner_prompt_id: null,
        card_id: null,
        closed_at: null,
        close_reason: null,
        escalated_from: null,
        urgency: "high",
        message_kind: "session-ask",
      },
    ]);
  });
});
