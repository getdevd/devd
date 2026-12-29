import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { OwnerReplyDeps } from "../../../src/poll/owner-reply.ts";
import { readOwnerReplies } from "../../../src/poll/owner-reply.ts";
import type { OwnerReply } from "../../../src/poll/owner-transport.ts";
import { reply, ScriptedOwnerTransport } from "../../helpers/scripted-owner-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Call = { kind: string; [k: string]: unknown };

function world(asks = 1) {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  mkdirSync(join(dir, "locks"));
  const ids: number[] = [];
  for (let i = 0; i < asks; i++) {
    const id = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: `em${i}`,
      to: "owner",
      text: "Ship it?",
    });
    store.appendEvent("owner.push", { message: id, telegram: 100 + id });
    ids.push(id);
  }
  // The store takes 30 ms to write an answer, so receipt and storage differ.
  const answerOwnerAsk = store.answerOwnerAsk.bind(store);
  store.answerOwnerAsk = (...args) => {
    clock.advance(30);
    return answerOwnerAsk(...args);
  };
  const transport = new ScriptedOwnerTransport();
  const queue: OwnerReply[] = [];
  const calls: Call[] = [];
  const warnings: string[] = [];
  const logs: string[] = [];
  const state = { fail: false };
  // The transport tells the owner what became of a press: an edit (100 ms) unless the ask is
  // unknown, then an answer (200 ms). A failed call is reported through `warn`.
  transport.settled = async (u, outcome, context) => {
    calls.push({ kind: "settled", outcome, ask: u.press?.ask, delivery: context.delivery });
    if (outcome !== "unknown") {
      clock.advance(100);
      if (state.fail) context.warn("edit of press", "edit down");
    }
    clock.advance(200);
    if (state.fail) context.warn("answer to press", "down");
  };
  const deps: OwnerReplyDeps = {
    store,
    clock,
    config: { owner_push: { transport_url: "http://owner.test" } },
    env: {},
    lockDir: join(dir, "locks"),
    warn: (l) => warnings.push(l),
    log: (l) => logs.push(l),
    transport,
  };
  const press = (updateId: number, ask: number, answer: "Yes" | "No", foreign = false) =>
    reply(updateId, {
      text: null,
      replyTo: null,
      press: { ask, answer },
      ...(foreign ? { foreign: true } : {}),
    });
  const feed = (...u: OwnerReply[]) => {
    queue.push(...u);
    transport.deliver(...queue);
  };
  return { store, ids, feed, calls, warnings, logs, state, deps, press, clock };
}

describe("owner press feedback", () => {
  test("a stored press toasts Recorded and edits the pushed message", async () => {
    const w = world();
    const a = w.ids[0] ?? 0;
    w.feed(w.press(1, a, "Yes"));
    await readOwnerReplies(w.deps);
    expect(w.calls).toEqual([{ kind: "settled", outcome: "stored", ask: a, delivery: 100 + a }]);
  });

  test("No gives Recorded: No and Answer: No", async () => {
    const w = world();
    const a = w.ids[0] ?? 0;
    w.feed(w.press(1, a, "No"));
    await readOwnerReplies(w.deps);
    expect(w.calls).toEqual([{ kind: "settled", outcome: "stored", ask: a, delivery: 100 + a }]);
    expect(
      w.store
        .messagesOf(["owner"])
        .filter((m) => m.reply_to === a)
        .map((m) => m.text),
    ).toEqual(["No"]);
  });

  test("an answered ask gets a toast and loses its buttons, nothing is stored", async () => {
    const w = world();
    const a = w.ids[0] ?? 0;
    w.feed(w.press(1, a, "Yes"), w.press(2, a, "No"));
    await readOwnerReplies(w.deps);
    expect(w.calls.slice(1)).toEqual([
      { kind: "settled", outcome: "answered", ask: a, delivery: 100 + a },
    ]);
    expect(w.store.messagesOf(["owner"]).filter((m) => m.reply_to === a)).toHaveLength(1);
  });

  test("unknown and foreign presses get Unknown ask, no edit, nothing stored", async () => {
    const w = world();
    const a = w.ids[0] ?? 0;
    w.feed(w.press(1, 9999, "Yes"), w.press(2, a, "Yes", true));
    await readOwnerReplies(w.deps);
    expect(w.calls).toEqual([
      { kind: "settled", outcome: "unknown", ask: 9999, delivery: undefined },
      { kind: "settled", outcome: "unknown", ask: a, delivery: 100 + a },
    ]);
    expect(w.store.hasReply(a)).toBe(false);
  });

  test("a foreign press on an answered ask gets Unknown ask and no edit", async () => {
    const w = world();
    const a = w.ids[0] ?? 0;
    w.feed(w.press(1, a, "Yes"), w.press(2, a, "No", true));
    await readOwnerReplies(w.deps);
    expect(w.calls.slice(1)).toEqual([
      { kind: "settled", outcome: "unknown", ask: a, delivery: 100 + a },
    ]);
  });

  test("a failing toast or edit warns, keeps the answer and the offset", async () => {
    const w = world(2);
    const a = w.ids[0] ?? 0;
    const b = w.ids[1] ?? 0;
    w.state.fail = true;
    w.feed(w.press(1, a, "Yes"), w.press(2, b, "No"));
    await readOwnerReplies(w.deps);
    expect(w.warnings).toHaveLength(4);
    expect(w.store.hasReply(a) && w.store.hasReply(b)).toBe(true);
    expect(w.store.newestEventOfKind("owner.reply-offset")?.data.offset).toBe(3);
    w.calls.length = 0;
    await readOwnerReplies(w.deps);
    expect(w.calls).toEqual([]);
  });

  test("the log line has the order receipt, stored, toast, and no token", async () => {
    const w = world(2);
    const a = w.ids[0] ?? 0;
    const b = w.ids[1] ?? 0;
    w.feed(
      w.press(1, a, "Yes"),
      w.press(2, a, "No"),
      w.press(3, 9999, "Yes"),
      w.press(4, b, "Yes", true),
    );
    await readOwnerReplies(w.deps);
    expect(w.logs).toHaveLength(4);
    const field = (l: string, k: string) => new RegExp(`${k}=(\\S+)`).exec(l)?.[1];
    const t = (l: string, k: string) => Date.parse(field(l, k) ?? "");
    const l1 = w.logs[0] ?? "";
    expect(l1.startsWith("listener.press")).toBe(true);
    // Receipt, then the 30 ms store, then the edit (100 ms) and the toast (200 ms).
    expect(t(l1, "received")).toBe(1_800_000_000_000);
    expect(t(l1, "stored")).toBe(1_800_000_000_030);
    expect(t(l1, "toast")).toBe(1_800_000_000_330);
    expect(field(l1, "received")).toMatch(/Z$/);
    expect(w.logs.map((l) => field(l, "stored"))).toEqual([
      field(l1, "stored"),
      "none",
      "none",
      "none",
    ]);
    expect(w.logs.map((l) => field(l, "outcome"))).toEqual([
      "stored",
      "answered",
      "unknown",
      "unknown",
    ]);
  });
});
