import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

function world() {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(NOW));
  if (!opened.ok) throw new Error(opened.error.kind);
  return { store: opened.value, path };
}

describe("Store.asksTo", () => {
  test("returns every ask to the address, ordered by id", () => {
    const { store, path } = world();
    const open = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "open",
    });
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "tell",
    });
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "owner",
      text: "other",
    });
    const answered = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:q",
      to: "em",
      text: "answered",
    });
    store.answerMessage(answered, "em", "done");
    const closed = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:r",
      to: "em",
      text: "closed",
    });
    new Database(path, { strict: true })
      .query("UPDATE messages SET closed_at = $at WHERE id = $id")
      .run({ at: NOW, id: closed });
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "copy",
      escalated_from: open,
    });
    expect(typeof store.asksTo).toBe("function");
    expect(store.asksTo("em")).toEqual([
      {
        id: 1,
        type: "ask",
        from_addr: "tl:p",
        to_addr: "em",
        text: "open",
        reply_to: null,
        created_at: NOW,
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
        id: 4,
        type: "ask",
        from_addr: "tl:q",
        to_addr: "em",
        text: "answered",
        reply_to: null,
        created_at: NOW,
        acked_at: NOW,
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
        from_addr: "tl:r",
        to_addr: "em",
        text: "closed",
        reply_to: null,
        created_at: NOW,
        acked_at: null,
        owner_prompt_id: null,
        card_id: null,
        closed_at: NOW,
        close_reason: null,
        escalated_from: null,
        urgency: "high",
        message_kind: "session-ask",
      },
      {
        id: 7,
        type: "ask",
        from_addr: "tl:p",
        to_addr: "em",
        text: "copy",
        reply_to: null,
        created_at: NOW,
        acked_at: null,
        owner_prompt_id: null,
        card_id: null,
        closed_at: null,
        close_reason: null,
        escalated_from: 1,
        urgency: "high",
        message_kind: "session-ask",
      },
    ]);
  });

  test("the SQL filters on type and address, and the plan searches by to_addr", () => {
    const src = readFileSync("src/core/store.ts", "utf8");
    const at = src.indexOf("asksTo(addr: string)");
    const body = src.slice(at, src.indexOf("\n  }\n", at));
    expect(body).toContain("type = 'ask' AND to_addr = $addr");
    expect(body).not.toContain(".filter(");
    const sql = /"(SELECT \* FROM messages[^"]*)"/.exec(body)?.[1] ?? "";
    expect(sql).not.toBe("");
    const { store, path } = world();
    store.addMessage({ kind: "session-ask", type: "ask", from: "tl:p", to: "em", text: "a" });
    const db = new Database(path, { strict: true });
    const plan = z
      .array(z.object({ detail: z.string() }))
      .parse(db.query(`EXPLAIN QUERY PLAN ${sql}`).all({ addr: "em" }));
    const node = plan.find((p) => p.detail.includes("messages"));
    expect(node?.detail).toMatch(/^SEARCH messages USING INDEX messages_to \(to_addr=\?/);
  });

  test("alert, pushedAsks and openAsks call asksTo, not messagesOf", () => {
    const files = ["src/poll/owner-push.ts", "src/poll/owner-reply.ts"];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(src).toContain("asksTo(");
      expect(src).not.toMatch(/messagesOf|messagesWhere/);
    }
    const store = readFileSync("src/core/store.ts", "utf8");
    const at = store.indexOf("const candidates = this.asksTo(");
    expect(at).toBeGreaterThan(0);
    const alertStart = store.lastIndexOf("atomicallyNow", at);
    expect(store.slice(alertStart, at + 400)).not.toMatch(/messagesOf|messagesWhere/);
  });
});
