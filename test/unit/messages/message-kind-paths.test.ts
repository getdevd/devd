/** The paths that send a message keep their recipient, text, urgency, class and repeat folding, and add a kind. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { type NewMessage, Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { requestEmDigest } from "../../../src/tick/em-digest.ts";
import { remindEmOfOwnerRequests } from "../../../src/tick/owner-reminder.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const linear = (env: string): Connection => ({
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: env,
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});
const STATES = ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
  id: name,
  name,
}));
const NO_QUIET: Config = { em: { quiet_start: "10:00", quiet_end: "10:00" } };

function world() {
  const clock = new FakeClock(0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const session = (id: string, name: string, role: "em" | "tl" | "engineer") =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: role === "em" ? null : "p",
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: 0,
    });
  session("em1", "em", "em");
  session("tl1", "tl:p", "tl");
  session("eng1", "eng:A-1", "engineer");
  return { store, clock };
}

const shape = (m: {
  from_addr: string;
  to_addr: string;
  text: string;
  urgency?: string | undefined;
}) => ({
  from: m.from_addr,
  to: m.to_addr,
  text: m.text,
  urgency: m.urgency,
});

describe("the same message with a kind", () => {
  test("the Engineer exit tell: done and blocked, once each", () => {
    const w = world();
    expect(w.store.recordSessionExit("eng1", "done")).toBe(true);
    const [done] = w.store.messagesOf(["tl:p"]);
    expect(done && shape(done)).toEqual({
      from: "devd",
      to: "tl:p",
      text: "A-1 ended (done)",
      urgency: "low",
    });
    expect(done?.message_kind).toBe("engineer-ended-done");
    expect(w.store.recordSessionExit("eng1", "done")).toBe(false);
    expect(w.store.messagesOf(["tl:p"])).toHaveLength(1);

    const b = world();
    b.store.appendEvent("card.blocked", { card: "A-1", session: "eng1", reason: "no key" });
    b.store.recordSessionExit("eng1", "blocked");
    const [blocked] = b.store.messagesOf(["tl:p"]);
    expect(blocked?.text).toBe("A-1 ended (blocked: no key)");
    expect(blocked?.message_kind).toBe("engineer-ended-blocked");
    expect(blocked?.urgency).toBe("low");

    const s = world();
    s.store.recordSessionExit("eng1", "stop");
    expect(s.store.messagesOf(["tl:p"])[0]?.message_kind).toBe("engineer-ended-other");
  });

  test("a notice sent once: the message, the event, its kind and key, and no second message", () => {
    const w = world();
    const send = () =>
      w.store.sendOnce(
        "tick.idle-ask",
        { key: "k1", card: "A-1" },
        { type: "ask", to: "tl:p", text: "eng:A-1 stopped idle", kind: "engineer-idle-ask" },
      );
    expect(send()).toBe(true);
    expect(send()).toBe(false);
    const rows = w.store.messagesOf(["tl:p"]);
    expect(rows.map((m) => [shape(m), m.type, m.message_kind])).toEqual([
      [
        { from: "devd", to: "tl:p", text: "eng:A-1 stopped idle", urgency: "high" },
        "ask",
        "engineer-idle-ask",
      ],
    ]);
    expect(w.store.eventsOfKind("tick.idle-ask").map((e) => e.data)).toEqual([
      { key: "k1", card: "A-1" },
    ]);
  });

  test("the digest prompt", () => {
    const w = world();
    const id = requestEmDigest(w.store, NO_QUIET, HOUR, {});
    expect(id).not.toBeNull();
    const row = id === null ? null : w.store.getMessage(id);
    expect(row && shape(row)).toEqual({
      from: "tick",
      to: "em",
      text: 'digest: a digest is due. Run devd tell owner "<digest>" --class SUMMARY --kind digest, with the block below, unchanged: send the block below as it is. You may add one line of your own after the block and no more.\nFYI: Digest 01:00 UTC — nothing needs you.\nMoved: A-1 in progress.\nStuck: nothing.\nYou: nothing.\nSpend today: 0.00 USD; no card landed (24 h)',
      urgency: "high",
    });
    expect(row?.message_kind).toBe("digest-due");
    expect(requestEmDigest(w.store, NO_QUIET, HOUR + MIN, {})).toBeNull();
    expect(w.store.messagesOf(["em"])).toHaveLength(1);
    expect(w.store.eventsOfKind("digest.sent")).toHaveLength(1);
  });

  test("the owner reminder", () => {
    const w = world();
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "owner",
      text: "BLOCKED: needs the deploy key",
      card_id: "A-1",
    });
    w.clock.advance(30 * MIN);
    const id = remindEmOfOwnerRequests(w.store, {}, w.clock.now());
    expect(id).not.toBeNull();
    const row = id === null ? null : w.store.getMessage(id);
    expect(row && shape(row)).toMatchObject({ from: "tick", to: "em", urgency: "high" });
    expect(row?.text).toContain(`id ${ask} | card A-1 | 30 min | BLOCKED: needs the deploy key`);
    expect(row?.message_kind).toBe("owner-reminder");
    expect(remindEmOfOwnerRequests(w.store, {}, w.clock.now())).toBeNull();
    expect(w.store.messagesOf(["em"]).filter((m) => m.from_addr === "tick")).toHaveLength(1);
  });

  test("a poll follow-up tell, once, through the poll pass", async () => {
    const w = world();
    const f = w.store.addFollowup("c1", "A-1", "check the logs");
    w.store.appendEvent("card.done", { card: "A-1", session: "x" });
    const { factory } = fakeFactory({ c1: new FakeTracker(STATES) });
    const config = {
      connections: { c1: linear("K1") },
      projects: { p: { repo: "o/one", connection: "c1" } },
    } satisfies Config;
    const pass = () =>
      pollOnce({ store: w.store, clock: w.clock, config, env: { K1: "k" }, tracker: factory });
    await pass();
    const rows = w.store.messagesOf(["tl:p"]);
    expect(rows.map((m) => [shape(m), m.message_kind])).toEqual([
      [
        {
          from: "poll",
          to: "tl:p",
          text: `follow-up ${f} on card A-1 (card is done): check the logs. End it with devd followup drop ${f} --reason <text>, or file it as a card.`,
          urgency: "high",
        },
        "followup",
      ],
    ]);
    await pass();
    expect(w.store.messagesOf(["tl:p"])).toHaveLength(1);
  });

  test("poll copies a generated answer down an ask chain with its kind, a person's answer with none", async () => {
    const w = world();
    const config = {
      connections: { c1: linear("K1") },
      projects: { p: { repo: "o/one", connection: "c1" } },
    } satisfies Config;
    const { factory } = fakeFactory({ c1: new FakeTracker(STATES) });
    const parent = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:p",
      text: "q1",
    });
    const child = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "q2",
    });
    w.store.appendEvent("ask.escalated", { message: parent, level: "em", ask: child });
    w.store.addDevdMessage({
      kind: "ask-auto-answered",
      type: "message",
      from: "auto:em",
      to: "tl:p",
      text: "answer",
      reply_to: child,
    });
    await pollOnce({ store: w.store, clock: w.clock, config, env: { K1: "k" }, tracker: factory });
    const copy = w.store.messagesOf(["eng:A-1"]).find((m) => m.reply_to === parent);
    if (copy === undefined) throw new Error("no copy of the answer");
    expect(copy.text).toBe("answer");
    expect(copy.message_kind).toBe("ask-auto-answered");
  });

  test("a repeat of an ask answered by the owner default copies the answer with its kind", () => {
    const w = world();
    const ask: NewMessage = { type: "ask", from: "eng:A-1", to: "owner", text: "which key?" };
    w.store.addMessage({
      kind: "session-ask",
      ...ask,
      owner_default: { text: "use key 1", timeout_ms: MIN },
    });
    w.clock.advance(2 * MIN);
    w.store.resolveOwnerAsksByDefault();
    const repeat = w.store.addMessage({ kind: "session-ask", ...ask });
    const copy = w.store.messagesOf(["eng:A-1"]).find((m) => m.reply_to === repeat);
    expect(copy?.text).toContain("Default taken: use key 1");
    expect(copy?.message_kind).toBe("owner-ask-default");
  });

  test("a repeat of an ask that a person answered copies the answer as a session-answer", () => {
    const w = world();
    const ask: NewMessage = { type: "ask", from: "eng:A-1", to: "em", text: "which key?" };
    const id = w.store.addMessage({ kind: "session-ask", ...ask });
    w.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "em",
      to: "eng:A-1",
      text: "key 2",
      reply_to: id,
    });
    const repeat = w.store.addMessage({ kind: "session-ask", ...ask });
    const copy = w.store.messagesOf(["eng:A-1"]).find((m) => m.reply_to === repeat);
    expect(copy?.text).toBe("key 2");
    expect(copy?.message_kind).toBe("session-answer");
  });
});
