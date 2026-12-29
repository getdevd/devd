import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { OutboxItem } from "../../../src/poll/owner-transport.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;

/** A fake clock that lets a test wait until the loop has armed its next timer. */
class SignalClock extends FakeClock {
  armed = 0;
  override timer(ms: number, fn: () => void): () => void {
    this.armed++;
    return super.timer(ms, fn);
  }
  /** Waits up to 5000 event-loop turns for `n` armed timers, then rejects so `finally` ends the loop. */
  async reached(n: number): Promise<void> {
    for (let turns = 0; this.armed < n; turns++) {
      if (turns >= 5000) throw new Error(`timer ${n} was never armed`);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

type Sent = { text: string; replyTo?: number };

async function world(failOn: number[] = [], latencyMs = 0) {
  const mod = await import("../../../src/poll/owner-push.ts");
  const dir = tempDir();
  const clock = new SignalClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  mkdirSync(join(dir, "locks"));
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
    started_at: clock.now(),
  });
  const sent: Sent[] = [];
  const sentAt: number[] = [];
  let calls = 0;
  let next = 500;
  const push = async ({ text, replyTo }: OutboxItem) => {
    calls++;
    clock.advance(latencyMs);
    if (failOn.includes(calls)) return err("boom");
    sent.push(replyTo === undefined ? { text } : { text, replyTo });
    sentAt.push(clock.now());
    return ok(next++);
  };
  const deps = {
    store,
    clock,
    config: { owner_push: { transport_url: "http://owner.test" } },
    env: {},
    transport: sendOnly(push),
    lockDir: join(dir, "locks"),
    warn: () => {},
  };
  expect(mod.pushOwnerMessages).toBeDefined();
  expect(mod.startOwnerPushLoop).toBeDefined();
  await mod.pushOwnerMessages(deps);
  const em = (text: string, type: "message" | "ask" = "message") =>
    store.addMessage({
      kind: "session-tell",
      type,
      from: "em1",
      to: "owner",
      text: `BLOCKED: ${text}`,
    });
  const ownerText = (update: number, telegram: number | null, read = true) => {
    const message = store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "hi",
      external_id: update,
    });
    if (read) store.ackMessages([message], ["em"]);
    store.appendEvent("owner.text", {
      update,
      message,
      telegram_message_id: telegram,
      channel: "telegram",
    });
  };
  return { mod, deps, store, clock, dir, sent, sentAt, em, ownerText };
}

describe("threaded EM replies", () => {
  test("each reply is threaded to its own owner text or ask", async () => {
    const w = await world();
    w.ownerText(1, 11);
    w.ownerText(2, 12);
    w.em("go?", "ask");
    w.ownerText(3, 13);
    await w.mod.pushOwnerMessages(w.deps); // pushes the ask: threaded to the newest earlier text, 12
    w.em("one");
    w.em("two");
    w.em("three");
    await w.mod.pushOwnerMessages(w.deps);
    expect(w.sent.map((s) => s.replyTo)).toEqual([12, 13, 500, 11]);
  });

  test("an unread owner text is no target: an unsolicited push is unthreaded and keeps it", async () => {
    const w = await world();
    w.ownerText(1, 11, false);
    w.em("unsolicited");
    await w.mod.pushOwnerMessages(w.deps);
    w.store.ackMessages([1], ["em"]);
    w.em("answer");
    await w.mod.pushOwnerMessages(w.deps);
    expect(w.sent.map((s) => s.replyTo)).toEqual([undefined, 11]);
  });

  test("a push after an ask is threaded to the ask's Telegram id", async () => {
    const w = await world();
    w.em("go?", "ask");
    await w.mod.pushOwnerMessages(w.deps);
    w.em("more");
    await w.mod.pushOwnerMessages(w.deps);
    expect(w.sent).toEqual([{ text: "BLOCKED: go?" }, { text: "BLOCKED: more", replyTo: 500 }]);
  });

  test("no target, or a target with no Telegram id, sends unthreaded", async () => {
    const w = await world();
    w.em("alone");
    w.ownerText(1, null);
    w.em("answer");
    await w.mod.pushOwnerMessages(w.deps);
    expect(w.sent).toEqual([{ text: "BLOCKED: alone" }, { text: "BLOCKED: answer" }]);
  });
});

describe("listener push loop", () => {
  test("five cycles each send within 30 s with no poll pass", async () => {
    const w = await world();
    const loop = w.mod.startOwnerPushLoop(w.deps);
    try {
      await w.clock.reached(1);
      for (let i = 0; i < 5; i++) {
        const stored = w.clock.now();
        w.em(`m${i}`);
        w.clock.advance(5000);
        await w.clock.reached(i + 2);
        expect(w.sent.length).toBe(i + 1);
        expect(w.sentAt[i] ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(stored + 30_000);
      }
    } finally {
      await loop.end();
    }
    expect(w.sent.map((s) => s.text)).toEqual(
      ["m0", "m1", "m2", "m3", "m4"].map((t) => `BLOCKED: ${t}`),
    );
  });

  test("five queued messages with 3 s sends all go out within 30 s of storage", async () => {
    const w = await world([], 3000);
    const loop = w.mod.startOwnerPushLoop(w.deps);
    try {
      await w.clock.reached(1);
      const stored = w.clock.now();
      for (let i = 0; i < 5; i++) w.em(`q${i}`);
      w.clock.advance(5000);
      await w.clock.reached(2);
      expect(w.sent).toHaveLength(5);
      for (const at of w.sentAt) expect(at - stored).toBeLessThanOrEqual(30_000);
    } finally {
      await loop.end();
    }
  });

  test("a poll pass racing an active listener cycle sends a message once", async () => {
    const w = await world();
    const loop = w.mod.startOwnerPushLoop(w.deps);
    try {
      await w.clock.reached(1);
      w.em("once");
      const poll = w.mod.pushOwnerMessages(w.deps);
      w.clock.advance(5000);
      await poll;
      await w.clock.reached(2);
      w.clock.advance(5000);
      await w.clock.reached(3);
    } finally {
      await loop.end();
    }
    expect(w.sent.map((s) => s.text)).toEqual(["BLOCKED: once"]);
  });

  test("a failed listener send is retried by the next cycle and goes out once", async () => {
    const w = await world([1]);
    const loop = w.mod.startOwnerPushLoop(w.deps);
    try {
      await w.clock.reached(1);
      w.em("retry");
      w.clock.advance(5000);
      await w.clock.reached(2);
      expect(w.sent).toEqual([]);
      w.clock.advance(5000);
      await w.clock.reached(3);
      w.clock.advance(5000);
      await w.clock.reached(4);
    } finally {
      await loop.end();
    }
    expect(w.sent.map((s) => s.text)).toEqual(["BLOCKED: retry"]);
  });

  test("the push rules refuse a long and an untagged EM message in listener mode", async () => {
    const w = await world();
    const loop = w.mod.startOwnerPushLoop(w.deps);
    try {
      await w.clock.reached(1);
      const long = `BLOCKED: ${"x".repeat(450)}`;
      w.store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "em1",
        to: "owner",
        text: long,
      });
      w.store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "em1",
        to: "owner",
        text: "FYI plain",
      });
      w.clock.advance(5000);
      await w.clock.reached(2);
      expect(w.sent).toEqual([]);
      expect(w.store.refusedPushes().map((r) => [r.reason, r.text])).toEqual([
        ["too-long", long],
        ["untagged", "FYI plain"],
      ]);
    } finally {
      await loop.end();
    }
  });
});
