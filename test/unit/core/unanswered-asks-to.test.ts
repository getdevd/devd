import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { spyMessageRowParses } from "../../helpers/message-row-spy.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

function openStore(): { store: Store; clock: FakeClock } {
  const clock = new FakeClock(T0);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { store: opened.value, clock };
}

/** Today's formula, before the SQL method: a `messagesOf` scan filtered and checked with `hasReply`. */
function legacyUnansweredAsksTo(store: Store, addr: string, atOrBefore: number): number[] {
  return store
    .messagesOf([addr])
    .filter((m) => m.to_addr === addr && m.type === "ask" && m.created_at <= atOrBefore)
    .filter((m) => !store.hasReply(m.id))
    .map((m) => m.id);
}

describe("unansweredAsksTo", () => {
  test("just before, at, and after the age limit", () => {
    const { store, clock } = openStore();
    const before = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "before",
    });
    clock.advance(MIN);
    const at = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:q",
      to: "em",
      text: "at",
    });
    clock.advance(MIN);
    const after = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:r",
      to: "em",
      text: "after",
    });

    // The cutoff that makes `before` just inside the limit, `at` exactly on it, and `after`
    // just past it (not yet due).
    const cutoff = store.getMessage(at)?.created_at ?? 0;
    const found = store.unansweredAsksTo("em", cutoff).map((m) => m.id);
    expect(found).toEqual([before, at]);
    expect(found).not.toContain(after);
  });

  test("with and without a reply, including a reply from auto:em", () => {
    const { store, clock } = openStore();
    const unanswered = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "u",
    });
    const answered = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:q",
      to: "em",
      text: "a",
    });
    expect(store.answerMessage(answered, "em", "reply").ok).toBe(true);
    const autoAnswered = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:r",
      to: "em",
      text: "b",
    });
    expect(store.answerMessage(autoAnswered, "auto:em", "reply").ok).toBe(true);
    clock.advance(MIN);

    const found = store.unansweredAsksTo("em", clock.now()).map((m) => m.id);
    expect(found).toEqual([unanswered]);
  });

  test("an answered, settled, sender-gone or closed ask is not returned; an open one is", () => {
    const { store, clock } = openStore();
    const EM = "5f0c1f6e-0000-4000-8000-000000000001";
    const TL = "5f0c1f6e-0000-4000-8000-000000000002";
    const open = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "open",
    });
    // The EM answers from its session id, not from the address "em".
    const replied = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:q",
      to: "em",
      text: "replied",
    });
    expect(store.answerMessage(replied, EM, "reply").ok).toBe(true);
    const settled = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:r",
      to: "em",
      text: "settled",
    });
    store.appendEvent("ask.settled", { message: settled });
    store.insertSession({
      session_id: TL,
      name: "tl:gone",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h-tl",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    const gone = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: TL,
      to: "em",
      text: "sender gone",
    });
    store.recordSessionExit(TL, null);
    clock.advance(MIN);

    // No ask is closed yet: the open rule itself excludes the three.
    for (const id of [replied, settled, gone]) expect(store.getMessage(id)?.closed_at).toBeNull();
    expect(store.unansweredAsksTo("em", clock.now()).map((m) => m.id)).toEqual([open]);
    expect(store.closeAsks()).toBe(3);
    expect(store.unansweredAsksTo("em", clock.now()).map((m) => m.id)).toEqual([open]);
  });

  test("a plain message to em is never returned", () => {
    const { store, clock } = openStore();
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "tell",
    });
    clock.advance(MIN);
    expect(store.unansweredAsksTo("em", clock.now())).toEqual([]);
  });

  test("gives the same ids as today's messagesOf + hasReply formula", () => {
    const { store, clock } = openStore();
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) {
      ids.push(
        store.addMessage({
          kind: "session-ask",
          type: "ask",
          from: `tl:p${i}`,
          to: "em",
          text: `ask ${i}`,
        }),
      );
      if (i % 2 === 0) store.answerMessage(ids[i] ?? 0, i % 4 === 0 ? "em" : "auto:em", "reply");
      clock.advance(MIN);
    }
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:px",
      to: "em",
      text: "tell",
    });
    const cutoff = clock.now() - 2 * MIN;
    expect(store.unansweredAsksTo("em", cutoff).map((m) => m.id)).toEqual(
      legacyUnansweredAsksTo(store, "em", cutoff),
    );
  });

  test("reads only the asks to the address among a pile of other messages", () => {
    const { store, clock } = openStore();
    for (let i = 0; i < 50; i++)
      store.addMessage({
        kind: "session-tell",
        type: "message",
        from: `x${i}`,
        to: `y${i}`,
        text: "noise",
      });
    const a = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "a",
    });
    const b = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:q",
      to: "em",
      text: "b",
    });
    clock.advance(MIN);

    const spy = spyMessageRowParses();
    const found = store.unansweredAsksTo("em", clock.now()).map((m) => m.id);
    spy.restore();
    expect(found).toEqual([a, b]);
    // The SQL selects the two matching asks only; it never parses the 50 noise rows.
    expect(spy.rows().map((r) => r.id)).toEqual([a, b]);
  });
});
