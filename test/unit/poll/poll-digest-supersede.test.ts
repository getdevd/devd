import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { specCapReminders } from "../../../src/poll/spec-cap-reminders.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SPEC = "specification caps:";
const ASK = "unanswered:";

function setup() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "db.sqlite"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const seed = (prefix: string, n: number, from = "poll") =>
    Array.from({ length: n }, (_, i) =>
      store.addMessage({
        kind: "session-tell",
        type: "message",
        from,
        to: "em",
        text: `${prefix} old ${i}`,
      }),
    );
  const pending = (prefix: string) =>
    store.pendingMessages(["em"]).filter((m) => m.text.startsWith(prefix));
  const dueSpecNotice = () => {
    const id = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "finding",
    });
    store.appendEvent("spec.cap-noticed", { card: "A-1", message: id, to: "em" });
    clock.advance(600_000);
  };
  const dueAsk = () => {
    store.addMessage({ kind: "session-ask", type: "ask", from: "tl:p", to: "em", text: "need" });
    clock.advance(1_000);
  };
  return { clock, store, seed, pending, dueSpecNotice, dueAsk };
}

test("a spec cap reminder leaves one unread digest and acks the four old ones", () => {
  const { store, seed, pending, dueSpecNotice, clock } = setup();
  try {
    const old = seed(SPEC, 4);
    dueSpecNotice();
    const [id] = specCapReminders(store, clock);
    expect(pending(SPEC).map((m) => m.id)).toEqual([id ?? 0]);
    for (const o of old) expect(store.getMessage(o)?.acked_at).not.toBeNull();
  } finally {
    store.close();
  }
});

test("an unanswered reminder leaves one unread digest and acks the four old ones", () => {
  const { store, seed, pending, dueAsk } = setup();
  try {
    const old = seed(ASK, 4);
    dueAsk();
    const [id] = store.remindUnansweredEm(0);
    expect(pending(ASK).map((m) => m.id)).toEqual([id ?? 0]);
    for (const o of old) expect(store.getMessage(o)?.acked_at).not.toBeNull();
  } finally {
    store.close();
  }
});

test("another poll kind and another sender stay unread, an acked digest is unchanged", () => {
  const { store, clock, seed, dueSpecNotice } = setup();
  try {
    const [acked] = seed(SPEC, 1);
    store.ackMessages([acked ?? 0], ["em"]);
    const ackedAt = store.getMessage(acked ?? 0)?.acked_at;
    clock.advance(5);
    const other = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "em",
      text: "outage: x",
    });
    const [human] = seed(SPEC, 1, "tl:p");
    dueSpecNotice();
    specCapReminders(store, clock);
    expect(store.getMessage(other)?.acked_at).toBeNull();
    expect(store.getMessage(human ?? 0)?.acked_at).toBeNull();
    expect(store.getMessage(acked ?? 0)?.acked_at).toBe(ackedAt ?? -1);
  } finally {
    store.close();
  }
});

test("a failed insert keeps the old digests unread in both reminder paths", () => {
  const { store, clock, seed, pending, dueSpecNotice, dueAsk } = setup();
  try {
    seed(SPEC, 2);
    seed(ASK, 2);
    dueSpecNotice();
    dueAsk();
    const real = store.addMessage.bind(store);
    store.addMessage = () => {
      throw new Error("insert failed");
    };
    expect(specCapReminders(store, clock)).toEqual([]);
    expect(() => store.remindUnansweredEm(0)).toThrow("insert failed");
    store.addMessage = real;
    expect(pending(SPEC)).toHaveLength(2);
    expect(pending(ASK)).toHaveLength(2);
  } finally {
    store.close();
  }
});
