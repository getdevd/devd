import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { liveSender } from "../../helpers/live-sender.ts";

function open(): Store {
  const s = Store.open(":memory:", new FakeClock(1));
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

function ask(s: Store): number {
  liveSender(s, "eng:A-1");
  return s.addMessage({ kind: "session-ask", type: "ask", from: "eng:A-1", to: "em", text: "q" });
}

describe("answerMessage acks the ask", () => {
  test("the answered ask leaves the recipient's pending list", () => {
    const s = open();
    const id = ask(s);
    expect(s.pendingMessages(["em"]).map((m) => m.id)).toEqual([id]);
    const r = s.answerMessage(id, "em", "a");
    expect(r.ok).toBe(true);
    expect(s.pendingMessages(["em"]).map((m) => m.id)).toEqual([]);
  });

  test("the ask and the reply stay in the history", () => {
    const s = open();
    const id = ask(s);
    const r = s.answerMessage(id, "em", "a");
    if (!r.ok) throw new Error("refused");
    const askRow = s.getMessage(id);
    const replyRow = s.getMessage(r.value);
    expect(askRow).not.toBeNull();
    expect(replyRow).not.toBeNull();
    expect(askRow?.type).toBe("ask");
    expect(askRow?.text).toBe("q");
    expect(replyRow?.reply_to).toBe(id);
  });

  test("a refused answer leaves the ask pending and the refusal unchanged", () => {
    const s = open();
    const id = ask(s);
    const t = s.addMessage({
      kind: "session-tell",
      type: "message",
      from: "eng:A-1",
      to: "em",
      text: "m",
    });
    const link = { prompt_id: 777, session_id: "none" };
    const bad = s.answerMessage(id, "em", "a", link);
    expect(bad).toEqual({ ok: false, error: { kind: "bad-owner-prompt", prompt_id: 777 } });
    expect(s.getMessage(id)?.acked_at).toBeNull();
    expect(s.pendingMessages(["em"]).map((m) => m.id)).toContain(id);
    expect(s.answerMessage(t, "em", "a")).toEqual({
      ok: false,
      error: { kind: "not-an-ask", id: t },
    });
    expect(s.answerMessage(9999, "em", "a")).toEqual({
      ok: false,
      error: { kind: "unknown", id: 9999 },
    });
    expect(s.getMessage(id)?.acked_at).toBeNull();
  });

  test("answering an already acked ask stores the reply", () => {
    const s = open();
    const id = ask(s);
    s.ackMessages([id], ["em"]);
    const r = s.answerMessage(id, "em", "a");
    expect(r.ok).toBe(true);
    if (r.ok) expect(s.getMessage(r.value)?.text).toBe("a");
  });
});
