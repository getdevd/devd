import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(path = join(tempDir(), "devd.db")): Store {
  const s = Store.open(path, new FakeClock(1));
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

/** An ask to `to`, claimed by a batch for `to` unless `claim` says otherwise. */
function claimed(s: Store, to = "em", claim: string | null = to): number {
  const id = s.addMessage({ kind: "session-ask", type: "ask", from: "eng:A-1", to, text: "q" });
  if (claim !== null) s.appendEvent("answerer.batch", { recipient: claim, ask_ids: [id] });
  return id;
}
/** Asserts the method exists, so a base without it fails by assertion, not by a TypeError. */
const has = (s: Store) => expect("storeAutoReply" in s).toBe(true);
/** The number of messages, read through the store's own query surface. */
const messages = (s: Store) => {
  let max = 0;
  while (s.getMessage(max + 1) !== null) max++;
  return max;
};

describe("storeAutoReply", () => {
  test("stores one reply that names its own id, and one event", () => {
    const s = open();
    has(s);
    const ask = claimed(s);
    const id = s.storeAutoReply(ask, "em", "Use X.", "D4");
    expect(id).not.toBeNull();
    const row = s.getMessage(id ?? 0);
    expect(row).toMatchObject({
      type: "message",
      from_addr: "auto:em",
      to_addr: "eng:A-1",
      reply_to: ask,
      text:
        `Use X.\n\nDecision: D4\n\n` +
        `If this does not settle it, run \`devd ask em "<why not>" --reply-to ${id}\`; em reads it.`,
    });
    // The reply is devd's own send, so it holds a registered kind and is not counted as untyped.
    expect(row?.message_kind).toBe("ask-auto-answered");
    const events = s.eventsOfKind("answerer.reply");
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toEqual({
      ask_id: ask,
      recipient: "em",
      quote: "D4",
    });
  });

  // Each case is a fresh store whose only defect is the one named, so no other check can
  // be the one that refuses it.
  const refused: [string, (s: Store) => number][] = [
    [
      "a message row",
      (s) => {
        const id = s.addMessage({
          kind: "session-tell",
          type: "message",
          from: "eng:A-1",
          to: "em",
          text: "m",
        });
        s.appendEvent("answerer.batch", { recipient: "em", ask_ids: [id] });
        return id;
      },
    ],
    [
      "an ask with reply_to",
      (s) => {
        const first = s.addMessage({
          kind: "session-ask",
          type: "ask",
          from: "eng:A-1",
          to: "em",
          text: "q",
        });
        const id = s.addMessage({
          kind: "session-ask",
          type: "ask",
          from: "eng:A-1",
          to: "em",
          text: "q",
          reply_to: first,
        });
        s.appendEvent("answerer.batch", { recipient: "em", ask_ids: [id] });
        return id;
      },
    ],
    [
      "an ask to another address",
      (s) => {
        const id = s.addMessage({
          kind: "session-ask",
          type: "ask",
          from: "eng:A-1",
          to: "tl:p",
          text: "q",
        });
        s.appendEvent("answerer.batch", { recipient: "em", ask_ids: [id] });
        return id;
      },
    ],
    ["an ask no batch claimed", (s) => claimed(s, "em", null)],
    ["an ask named by a batch for another recipient", (s) => claimed(s, "em", "tl:p")],
    [
      "an acked ask",
      (s) => {
        const id = claimed(s);
        s.ackMessages([id], ["em"]);
        return id;
      },
    ],
    [
      "an ask with a later auto message to its sender",
      (s) => {
        const id = claimed(s);
        s.addMessage({
          kind: "session-tell",
          type: "message",
          from: "auto:em",
          to: "eng:A-1",
          text: "x",
        });
        return id;
      },
    ],
  ];
  test.each(refused)("returns null and stores nothing for %s", (_name, setup) => {
    const s = open();
    has(s);
    const id = setup(s);
    const total = messages(s);
    expect(s.storeAutoReply(id, "em", "a", "q")).toBeNull();
    expect(messages(s)).toBe(total);
    expect(s.eventsOfKind("answerer.reply")).toHaveLength(0);
  });

  test("settles the ask for the open-ask and answerer reads", () => {
    const s = open();
    has(s);
    const ask = claimed(s);
    const other = s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:B-1",
      to: "em",
      text: "q",
    });
    s.storeAutoReply(ask, "em", "a", "q");
    expect(s.hasAutoReply(ask)).toBe(true);
    expect(s.hasReply(ask)).toBe(true);
    expect(s.answerableAsks("em", 100)).not.toContain(ask);
    expect(s.hasAutoReply(other)).toBe(false);
  });

  test("throws for a recipient that is not em or tl:<project>, and works for the others", () => {
    const s = open();
    has(s);
    const ask = claimed(s);
    const total = () => messages(s);
    const before = total();
    for (const r of ["tl:", "", "tl", "eng:x", "auto:em", "7f0c2f4e-0000-4000-8000-000000000000"]) {
      expect(() => s.storeAutoReply(ask, r, "a", "q")).toThrow();
    }
    expect(total()).toBe(before);
    expect(s.eventsOfKind("answerer.reply")).toHaveLength(0);
    expect(s.storeAutoReply(ask, "em", "a", "q")).not.toBeNull();
    const tl = claimed(s, "tl:p1");
    expect(s.storeAutoReply(tl, "tl:p1", "a", "q")).not.toBeNull();
    const events = s.eventsOfKind("answerer.reply").length;
    expect(s.storeAutoReply(99999, "em", "a", "q")).toBeNull();
    expect(s.eventsOfKind("answerer.reply")).toHaveLength(events);
  });

  test.each([
    ["the event insert", "events", "INSERT"],
    ["the text update", "messages", "UPDATE"],
  ])("a failure of %s leaves no reply and no event", (_name, table, op) => {
    const path = join(tempDir(), "devd.db");
    const s = open(path);
    has(s);
    const ask = claimed(s);
    const raw = new Database(path);
    raw.run(
      `CREATE TRIGGER boom BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT, 'forced'); END`,
    );
    const total = messages(s);
    expect(() => s.storeAutoReply(ask, "em", "a", "q")).toThrow();
    raw.run("DROP TRIGGER boom");
    raw.close();
    expect(messages(s)).toBe(total);
    expect(s.eventsOfKind("answerer.reply")).toHaveLength(0);
    expect(s.hasAutoReply(ask)).toBe(false);
  });

  test("takes the write lock before any check", () => {
    const path = join(tempDir(), "devd.db");
    const s = open(path);
    has(s);
    const ok = claimed(s);
    const no = claimed(s, "em", null);
    const spies = [
      spyOn(Database.prototype, "run"),
      spyOn(Database.prototype, "query"),
      spyOn(Database.prototype, "prepare"),
    ];
    // The statements recorded by all three spies, in the order they were called.
    const statements = () =>
      spies
        .flatMap((spy) =>
          spy.mock.calls.map((call, i) => ({
            order: spy.mock.invocationCallOrder[i] ?? 0,
            sql: String(call[0]).trim().replace(/\s+/g, " "),
          })),
        )
        .sort((x, y) => x.order - y.order)
        .map((x) => x.sql);
    try {
      const cases: [number, boolean][] = [
        [ok, true],
        [no, false],
      ];
      for (const [id, stores] of cases) {
        for (const spy of spies) spy.mockClear();
        expect(s.storeAutoReply(id, "em", "a", "q") !== null).toBe(stores);
        const sql = statements();
        expect(sql[0]).toBe("BEGIN IMMEDIATE");
        expect(sql.findIndex((x) => x.startsWith("SELECT"))).toBeGreaterThan(0);
        if (!stores) expect(sql.at(-1)).toBe("ROLLBACK");
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
