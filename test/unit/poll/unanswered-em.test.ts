import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_SET_KEYS } from "../../../src/cli/config.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const digest = (...ids: number[]) =>
  `unanswered: ${ids.length} requests need an answer. Recent request IDs: ${ids.slice(-5).reverse().join(", ")}. Full originals (filter IDs before display): devd messages em --json`;

function rig(after?: number) {
  const path = join(tempDir(), "db.sqlite");
  const clock = new FakeClock(1_800_000_000_000);
  const open = () => {
    const result = Store.open(path, clock);
    if (!result.ok) throw new Error(result.error.kind);
    return result.value;
  };
  let store = open();
  const home = homeWith({ machines: { hq: { slots: 4 } }, projects: { p: { repo: tempDir() } } });
  const loaded = loadConfig(join(home, ".devd", "config.json"));
  if (!loaded.ok) throw new Error("config");
  const config = {
    ...loaded.value,
    ...(after === undefined ? {} : { blocked: { after_min: after } }),
  };
  return {
    clock,
    get store() {
      return store;
    },
    restart() {
      store.close();
      store = open();
    },
    async poll() {
      await pollOnce({
        store,
        clock,
        config,
        env: {},
        tracker: () => {
          throw new Error("no tracker");
        },
      });
    },
    alerts() {
      return store.messagesOf(["em"]).filter((m) => m.from_addr === "poll" && m.type === "message");
    },
    ask(from: string, text = "help", acked = false) {
      return store.addMessage({ kind: "session-ask", type: "ask", from, to: "em", text, acked });
    },
  };
}

test("a follow-up to the EM is alerted until explicitly answered", async () => {
  const r = rig();
  const earlier = r.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "em",
    to: "tl:one",
    text: "earlier",
  });
  const followup = r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:one",
    to: "em",
    text: "follow-up",
    reply_to: earlier,
  });
  r.clock.advance(11 * MIN);
  await r.poll();
  expect(r.alerts().map((m) => m.text)).toEqual([digest(followup)]);
  r.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "em",
    to: "tl:one",
    text: "answer",
    reply_to: followup,
  });
  r.clock.advance(31 * MIN);
  await r.poll();
  expect(r.alerts()).toHaveLength(1);
});

test("an answered original suppresses its actual escalated child", async () => {
  const r = rig();
  const original = r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: "tl:p",
    text: "help",
  });
  r.clock.advance(30 * MIN);
  await r.poll();
  const child = r.store.messagesOf(["em"]).find((m) => m.type === "ask" && m.from_addr === "tl:p");
  expect(child).toBeDefined();
  r.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: "eng:A-1",
    text: "resolved",
    reply_to: original,
  });
  r.clock.advance(11 * MIN);
  await r.poll();
  expect(r.alerts()).toHaveLength(0);
});

test("reminders survive restart and repeat after thirty minutes", async () => {
  const r = rig();
  const first = r.ask("tl:one", "😀".repeat(150), true);
  const second = r.ask("tl:two", "second");
  r.clock.advance(5 * MIN);
  await r.poll();
  expect(r.alerts()).toHaveLength(0);
  r.clock.advance(6 * MIN);
  await r.poll();
  expect(r.alerts().map((m) => m.text)).toEqual([digest(first, second)]);
  r.clock.advance(10 * MIN);
  r.restart();
  await r.poll();
  expect(r.alerts()).toHaveLength(1);
  r.clock.advance(21 * MIN);
  await r.poll();
  expect(r.alerts()).toHaveLength(2);
});

test("an ask the store has closed is not reminded, and an open one still is", async () => {
  const r = rig();
  // A later message from the EM to the sender closes the ask, linked or not.
  const closed = r.ask("tl:one", "closed");
  r.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "em",
    to: "tl:one",
    text: "unlinked",
  });
  const open = r.ask("tl:two", "still open");
  r.clock.advance(11 * MIN);
  await r.poll();
  expect(r.store.getMessage(closed)?.closed_at).not.toBeNull();
  expect(r.alerts().map((m) => m.text)).toEqual([digest(open)]);
});

test("a sender's own follow-up does not close its ask, and an EM question back does", async () => {
  const r = rig();
  const first = r.ask("tl:one", "first");
  const second = r.ask("tl:two", "second");
  r.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:one",
    to: "em",
    text: "context",
    reply_to: first,
  });
  r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "tl:two",
    text: "clarify",
    reply_to: second,
  });
  r.clock.advance(11 * MIN);
  await r.poll();
  expect(r.alerts().map((m) => m.text)).toEqual([digest(first)]);
});

test("reminders are notified before tracker project processing can fail", async () => {
  const r = rig();
  r.ask("tl:p", "decision");
  r.clock.advance(11 * MIN);
  const home = homeWith({ machines: { hq: { slots: 4 } }, projects: { p: { repo: tempDir() } } });
  const loaded = loadConfig(join(home, ".devd", "config.json"));
  if (!loaded.ok) throw new Error("config");
  const config = {
    ...loaded.value,
    projects: { p: { repo: tempDir(), connection: "missing" } },
  };
  r.store.openOutage = () => {
    throw new Error("outage storage failed");
  };
  const notified: number[] = [];
  await expect(
    pollOnce({
      store: r.store,
      clock: r.clock,
      config,
      env: {},
      tracker: () => {
        throw new Error("no tracker");
      },
      notifyReminders: async (ids) => {
        notified.push(...ids);
      },
    }),
  ).rejects.toThrow("outage storage failed");
  expect(notified).toEqual(r.alerts().map((m) => m.id));
  expect(notified).toHaveLength(1);
});

test("configured threshold and role guidance", async () => {
  const r = rig(20);
  r.ask("tl:one");
  r.clock.advance(19 * MIN);
  await r.poll();
  expect(r.alerts()).toHaveLength(0);
  r.clock.advance(MIN);
  await r.poll();
  expect(r.alerts()).toHaveLength(1);
  for (const after_min of [0, 121, 1.5])
    expect(Config.safeParse({ blocked: { after_min } }).success).toBe(false);
  expect(CONFIG_SET_KEYS.some((k) => k.key === "blocked.after_min")).toBe(true);
  expect(readFileSync("roles/em.md", "utf8")).toContain(
    "Answer open asks first, before other work.",
  );
});

test("a linked grandparent answer suppresses the descendant but an unrelated answer does not", async () => {
  const r = rig();
  const root = r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: "tl:p",
    text: "root",
  });
  const mid = r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p",
    to: "lead",
    text: "middle",
  });
  const child = r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "lead",
    to: "em",
    text: "descendant",
  });
  r.store.appendEvent("ask.escalated", { message: root, ask: mid, level: "lead" });
  r.store.appendEvent("ask.escalated", { message: mid, ask: child, level: "em" });
  const other = r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:B-1",
    to: "tl:p",
    text: "other",
  });
  r.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: "eng:B-1",
    text: "done",
    reply_to: other,
  });
  r.clock.advance(11 * MIN);
  await r.poll();
  expect(r.alerts().map((m) => m.text)).toEqual([digest(child)]);
  r.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: "eng:A-1",
    text: "resolved",
    reply_to: root,
  });
  r.clock.advance(31 * MIN);
  await r.poll();
  expect(r.alerts()).toHaveLength(1);
});

test("failed reminder insertion rolls back the cadence and poll retries", async () => {
  const r = rig();
  const ask = r.ask("tl:one");
  r.clock.advance(11 * MIN);
  const add = r.store.addMessage.bind(r.store);
  r.store.addMessage = (message) => {
    if (message.from === "poll") throw new Error("synthetic insert failure");
    return add(message);
  };
  await r.poll();
  expect(r.alerts()).toHaveLength(0);
  r.store.addMessage = add;
  await r.poll();
  expect(r.alerts().map((m) => m.text)).toEqual([digest(ask)]);
});

test("a linked answer to an escalated child reaches the EM ask before reminders", async () => {
  const r = rig();
  const ask = r.ask("tl:p", "decision");
  const child = r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "lead",
    text: "escalated",
  });
  r.store.appendEvent("ask.escalated", { message: ask, ask: child, level: "lead" });
  r.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "lead",
    to: "em",
    text: "decided",
    reply_to: child,
  });
  r.clock.advance(11 * MIN);
  await r.poll();
  expect(r.alerts()).toHaveLength(0);
  expect(r.store.unansweredAsksFrom(["tl:p"])).toHaveLength(0);
});

test("linked non-answers to escalations do not resolve the original asks", async () => {
  const r = rig();
  const expected: number[] = [];
  for (const sender of ["tl:one", "tl:two"]) {
    const kind = sender === "tl:one" ? "message" : "ask";
    const original = r.ask(sender, kind);
    expected.push(original);
    const child = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "lead",
      text: "escalated",
    });
    r.store.appendEvent("ask.escalated", { message: original, ask: child, level: "lead" });
    const nonAnswer = r.store.addMessage({
      kind: "session-answer",
      type: kind,
      from: kind === "message" ? "em" : "lead",
      to: kind === "message" ? "lead" : "em",
      text: "not an answer",
      reply_to: child,
    });
    if (kind === "ask") expected.push(nonAnswer);
  }
  r.clock.advance(11 * MIN);
  await r.poll();
  expect(r.alerts().map((m) => m.text)).toEqual([digest(...expected)]);
});

test("an old poll alert never generates another alert", async () => {
  const r = rig();
  r.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "poll",
    to: "em",
    text: "unanswered: tl:p since 11 min: old",
  });
  r.clock.advance(11 * MIN);
  await r.poll();
  expect(r.alerts()).toHaveLength(1);
});

test("a downstream answer suppresses reminders even if answer propagation fails", async () => {
  const r = rig();
  const ask = r.ask("tl:p", "decision");
  const child = r.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "lead",
    text: "escalated",
  });
  r.store.appendEvent("ask.escalated", { message: ask, ask: child, level: "lead" });
  r.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "lead",
    to: "em",
    text: "decided",
    reply_to: child,
  });
  const add = r.store.addMessage.bind(r.store);
  r.store.addMessage = (message) => {
    if (message.from === "em" && message.to === "tl:p") throw new Error("synthetic copy failure");
    return add(message);
  };
  r.clock.advance(11 * MIN);
  await r.poll();
  expect(r.alerts()).toHaveLength(0);
});
