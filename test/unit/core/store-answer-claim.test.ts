import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { liveSender } from "../../helpers/live-sender.ts";
import { tempDir } from "../../helpers/tmp.ts";

const N = z.object({ n: z.number() });
const DAY = "2026-10-20";

function open(path = ":memory:"): Store {
  const s = Store.open(path, new FakeClock(1));
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

const ask = (s: Store, to = "em", from = "eng:A-1", text = "q") => {
  liveSender(s, from);
  return s.addMessage({ kind: "session-ask", type: "ask", from, to, text });
};
const tell = (s: Store, from: string, to: string) =>
  s.addMessage({ kind: "session-tell", type: "message", from, to, text: "m" });
/** Asserts the methods exist, so a base without them fails by assertion, not by a TypeError. */
const has = (s: Store) => {
  expect("answerableAsks" in s).toBe(true);
  expect("claimAnswerBatch" in s).toBe(true);
};
const batches = (s: Store) => s.eventsOfKind("answerer.batch");

describe("answerableAsks", () => {
  test("returns pending, unsettled, plain asks to the recipient, oldest first", () => {
    const s = open();
    has(s);
    const a = ask(s);
    const acked = ask(s);
    s.ackMessages([acked], ["em"]);
    tell(s, "eng:A-1", "em");
    const other = ask(s, "tl:p");
    const long = ask(s, "em", "eng:A-1", "x".repeat(4001));
    const exact = ask(s, "em", "eng:A-1", "x".repeat(4000));
    const followUp = ask(s);
    s.answerMessage(a, "owner", "x"); // a reply to `a` from anyone answers it
    const claimedId = ask(s);
    s.claimAnswerBatch("em", [claimedId], DAY, 5);
    const got = s.answerableAsks("em", 100);
    expect(got).toContain(exact);
    expect(got).toContain(followUp);
    for (const id of [a, acked, other, long, claimedId]) expect(got).not.toContain(id);
    expect([...got]).toEqual([...got].sort((x, y) => x - y));
    expect(s.claimAnswerBatch("em", [exact], DAY, 5)).toEqual([exact]);
  });

  test("a long text with a NUL early on is still too long", () => {
    const s = open();
    has(s);
    ask(s, "em", "eng:A-1", `a\0${"x".repeat(4000)}`);
    const ok = ask(s, "em", "eng:A-1", `a\0${"x".repeat(3998)}`);
    expect(s.answerableAsks("em", 10)).toEqual([ok]);
    expect(s.claimAnswerBatch("em", [ok - 1, ok], DAY, 9)).toEqual([ok]);
  });

  test("limit picks the oldest; 0 gives none", () => {
    const s = open();
    has(s);
    const ids = Array.from({ length: 12 }, () => ask(s));
    expect(s.answerableAsks("em", 10)).toEqual(ids.slice(0, 10));
    expect(s.answerableAsks("em", 1)).toEqual(ids.slice(0, 1));
    expect(s.answerableAsks("em", 0)).toEqual([]);
    expect(s.answerableAsks("em", 100)).toEqual(ids);
  });

  test("an ask with a reply_to is left out", () => {
    const path = join(tempDir(), "devd.db");
    const s = open(path);
    has(s);
    const first = ask(s);
    const raw = new Database(path);
    raw.run(
      `INSERT INTO messages (type, from_addr, to_addr, text, reply_to, created_at)
       VALUES ('ask', 'eng:A-9', 'em', 'again', ${first}, 1)`,
    );
    raw.close();
    expect(s.answerableAsks("em", 10)).toEqual([first]);
    s.close();
  });

  test("a settled ask is left out; replies elsewhere do not settle it", () => {
    const s = open();
    has(s);
    // Three earlier messages of each pair come before the ask, so only the later one settles.
    const before = (from: string, to: string) => {
      for (let i = 0; i < 3; i++) tell(s, from, to);
    };
    before("em", "eng:A-1");
    const byMe = ask(s, "em", "eng:A-1");
    before("em", "eng:A-2");
    const byAuto = ask(s, "em", "eng:A-2");
    before("tl:p", "eng:A-6");
    const byAutoTl = ask(s, "tl:p", "eng:A-6");
    const thirdMe = ask(s, "em", "eng:A-3");
    const thirdAuto = ask(s, "em", "eng:A-4");
    before("em", "eng:A-5");
    const early = ask(s, "em", "eng:A-5");
    tell(s, "em", "eng:A-1");
    tell(s, "auto:em", "eng:A-2");
    tell(s, "auto:tl:p", "eng:A-6");
    tell(s, "em", "eng:other");
    tell(s, "auto:em", "eng:other");
    expect(s.answerableAsks("em", 100)).toEqual([thirdMe, thirdAuto, early]);
    expect(s.answerableAsks("tl:p", 100)).toEqual([]);
    expect(s.claimAnswerBatch("em", [byMe, byAuto], DAY, 9)).toBeNull();
    expect(s.claimAnswerBatch("tl:p", [byAutoTl], DAY, 9)).toBeNull();
  });

  test("limit -1, 1.5, NaN and 101 throw; 0 and 100 do not; nothing is stored", () => {
    const s = open();
    has(s);
    ask(s);
    for (const bad of [-1, 1.5, Number.NaN, 101]) {
      expect(() => s.answerableAsks("em", bad)).toThrow();
    }
    expect(s.answerableAsks("em", 0)).toEqual([]);
    expect(s.answerableAsks("em", 100)).toHaveLength(1);
    expect(batches(s)).toEqual([]);
  });
});

describe("claimAnswerBatch", () => {
  test("a mixed claim records only the eligible ask and counts once", () => {
    const path = join(tempDir(), "devd.db");
    const s = open(path);
    has(s);
    const good = ask(s);
    const message = tell(s, "eng:A-1", "em");
    const long = ask(s, "em", "eng:A-1", "x".repeat(4001));
    const other = ask(s, "tl:p");
    const done = ask(s);
    const raw = new Database(path);
    raw.run(
      `INSERT INTO messages (type, from_addr, to_addr, text, reply_to, created_at)
       VALUES ('ask', 'eng:A-9', 'em', 'again', ${good}, 1)`,
    );
    const followUp = N.parse(raw.query("SELECT max(id) AS n FROM messages").get()).n;
    const calls = () => N.parse(raw.query("SELECT sum(calls) AS n FROM answerer_calls").get()).n;
    expect(s.claimAnswerBatch("em", [done], DAY, 9)).toEqual([done]);
    expect(calls()).toBe(1);
    const mixed = [message, followUp, long, other, done, good];
    expect(s.claimAnswerBatch("em", mixed, DAY, 9)).toEqual([good]);
    expect(calls()).toBe(2);
    expect(batches(s).map((e) => e.data)).toEqual([
      { recipient: "em", ask_ids: [done] },
      { recipient: "em", ask_ids: [good] },
    ]);
    raw.close();
    s.close();
  });

  test("an ask acked or answered between choosing and claiming is dropped", () => {
    const s = open();
    has(s);
    const [a, b, c, d] = [ask(s), ask(s, "em", "eng:A-2"), ask(s, "em", "eng:A-3"), ask(s)];
    const chosen = s.answerableAsks("em", 10);
    expect(chosen).toEqual([a, b, c, d]);
    s.ackMessages([a], ["em"]);
    tell(s, "em", "eng:A-2");
    tell(s, "auto:em", "eng:A-3");
    expect(s.claimAnswerBatch("em", chosen, DAY, 9)).toEqual([d]);
  });

  test("11 ids scrambled with a duplicate give the 10 oldest distinct", () => {
    const s = open();
    has(s);
    const ids = Array.from({ length: 11 }, () => ask(s));
    const at = (i: number) => ids.slice(i)[0] ?? 0;
    const scrambled = [
      at(7),
      at(0),
      at(10),
      at(3),
      at(3),
      ...ids.filter((_, i) => ![7, 0, 10, 3].includes(i)),
    ];
    const got = s.claimAnswerBatch("em", scrambled, DAY, 9);
    expect(got).toEqual(ids.slice(0, 10));
    expect(batches(s).map((e) => e.data)).toEqual([{ recipient: "em", ask_ids: ids.slice(0, 10) }]);
    expect(s.answerableAsks("em", 100)).toEqual(ids.slice(10));
  });

  test("an empty claim and a claim at the cap return null and change nothing", () => {
    const path = join(tempDir(), "devd.db");
    let s = open(path);
    has(s);
    const [a, b] = [ask(s), ask(s)];
    s.close();
    s = open(path);
    const raw = new Database(path);
    const calls = () => N.parse(raw.query("SELECT sum(calls) AS n FROM answerer_calls").get()).n;
    expect(s.claimAnswerBatch("em", [], DAY, 1)).toBeNull();
    expect(raw.query("SELECT count(*) AS n FROM answerer_calls").get()).toEqual({ n: 0 });
    expect(s.claimAnswerBatch("em", [a], DAY, 1)).toEqual([a]);
    expect(calls()).toBe(1);
    s.close();
    s = open(path);
    expect(s.claimAnswerBatch("em", [b], DAY, 1)).toBeNull();
    expect(s.claimAnswerBatch("em", [b], DAY, 0)).toBeNull();
    expect(calls()).toBe(1);
    expect(batches(s)).toHaveLength(1);
    expect(s.answerableAsks("em", 10)).toEqual([b]);
    expect(s.claimAnswerBatch("em", [b], "2026-10-21", 1)).toEqual([b]);
    raw.close();
    s.close();
  });

  test("a role address is required; nothing is stored", () => {
    const s = open();
    has(s);
    const a = ask(s, "eng:x");
    for (const bad of [
      "eng:x",
      "00000000-0000-4000-8000-000000000000",
      "owner",
      "auto:em",
      "tl:",
    ]) {
      expect(() => s.answerableAsks(bad, 10)).toThrow();
      expect(() => s.claimAnswerBatch(bad, [a], DAY, 9)).toThrow();
    }
    expect(batches(s)).toEqual([]);
  });

  test("a failed batch-event insert keeps no count and no claim", () => {
    const path = join(tempDir(), "devd.db");
    const s = open(path);
    has(s);
    const a = ask(s);
    const raw = new Database(path);
    raw.run(
      `CREATE TRIGGER no_batch BEFORE INSERT ON events WHEN NEW.kind = 'answerer.batch'
       BEGIN SELECT RAISE(ABORT, 'forced'); END`,
    );
    expect(() => s.claimAnswerBatch("em", [a], DAY, 9)).toThrow();
    expect(N.parse(raw.query("SELECT count(*) AS n FROM answerer_calls").get()).n).toBe(0);
    expect(s.answerableAsks("em", 10)).toEqual([a]);
    raw.close();
    s.close();
  });

  test("the answerer's count is separate from the pane check's", () => {
    const path = join(tempDir(), "devd.db");
    const s = open(path);
    has(s);
    const [a, b] = [ask(s), ask(s)];
    expect(s.takePaneCheckCall(DAY, 1)).toBe(true);
    expect(s.claimAnswerBatch("em", [a], DAY, 1)).toEqual([a]);
    expect(s.takePaneCheckCall(DAY, 1)).toBe(false);
    expect(s.claimAnswerBatch("em", [b], DAY, 1)).toBeNull();
    expect(s.claimAnswerBatch("em", [b], "2026-10-21", 1)).toEqual([b]);
    const raw = new Database(path);
    expect(N.parse(raw.query("SELECT sum(calls) AS n FROM pane_check_calls").get()).n).toBe(1);
    expect(N.parse(raw.query("SELECT sum(calls) AS n FROM answerer_calls").get()).n).toBe(2);
    raw.close();
    s.close();
  });
});
