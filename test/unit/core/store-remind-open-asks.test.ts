/** The unanswered-ask reminder to the EM names only asks that are still open. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world() {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const ask = (from: string) =>
    store.addMessage({ kind: "session-ask", type: "ask", from, to: "em", text: "q" });
  const reminders = () => store.messagesOf(["em"]).filter((m) => m.from_addr === "poll");
  const alerts = () =>
    new Database(path, { strict: true }).query("SELECT ask_id FROM unanswered_ask_alerts").all();
  return { store, ask, reminders, alerts };
}

test("a reminder counts and alerts only the open ask", () => {
  const { store, ask, reminders, alerts } = world();
  store.insertSession({
    session_id: "tl-gone",
    name: "tl:g",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  store.recordSessionExit("tl-gone", null);
  const a = ask("tl:a");
  const b = ask("tl:b");
  const c = ask("tl:c");
  const d = ask("tl-gone");
  store.addMessage({ kind: "session-tell", type: "message", from: "em", to: "tl:b", text: "done" });
  store.appendEvent("ask.settled", { message: c });
  expect(store.closeAsks()).toBe(3);
  expect(store.getMessage(b)?.close_reason).toBe("answered");
  expect(store.getMessage(c)?.close_reason).toBe("settled");
  expect(store.getMessage(d)?.close_reason).toBe("sender-gone");
  store.remindUnansweredEm(0);
  const notes = reminders();
  expect(notes).toHaveLength(1);
  expect(notes[0]?.text).toContain("unanswered: 1 requests");
  expect(notes[0]?.text).toContain(`Recent request IDs: ${a}.`);
  const alerted = alerts();
  expect(alerted).toEqual([{ ask_id: a }]);
  store.close();
});

test("an ask answered after the last close pass is not reminded", () => {
  const { store, ask, reminders } = world();
  ask("tl:e");
  store.addMessage({ kind: "session-tell", type: "message", from: "em", to: "tl:e", text: "done" });
  store.remindUnansweredEm(0);
  expect(reminders()).toHaveLength(0);
  store.close();
});
