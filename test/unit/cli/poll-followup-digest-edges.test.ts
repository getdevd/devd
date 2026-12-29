import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const conn: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K1",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const STATES = ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
  id: name,
  name,
}));
const config = {
  connections: { c1: conn, c2: { ...conn, api_key_env: "K2" } },
  projects: { p1: { repo: "o/one", connection: "c1" }, p2: { repo: "o/two", connection: "c2" } },
} satisfies Config;

function setup() {
  const path = join(tempDir(), "d.db");
  const clock = new FakeClock(1_000);
  const res = Store.open(path, clock);
  if (!res.ok) throw new Error(res.error.kind);
  const store = res.value;
  const { factory } = fakeFactory({ c1: new FakeTracker(STATES), c2: new FakeTracker(STATES) });
  const pass = async () =>
    (await pollOnce({ store, clock, config, env: { K1: "k", K2: "k" }, tracker: factory }))
      .projects[0]?.followups;
  const seed = (n: number, c = "c1", card = "A-1") => {
    const ids: number[] = [];
    for (let i = 0; i < n; i++) ids.push(store.addFollowup(c, card, `t${i}`));
    store.appendEvent("card.done", { card, session: "x" });
    return ids;
  };
  return { path, clock, store, pass, seed };
}

const lineOf = (id: number, text: string) =>
  `follow-up ${id} on card A-1 (card is done): ${text}. End it with devd followup drop ${id} --reason <text>, or file it as a card.`;

describe("poll follow-up digest edges", () => {
  test("three new follow-ups make one message with every id, card and text; a second pass adds none", async () => {
    const t = setup();
    const [a = -1, b = -1, c = -1] = t.seed(3);
    expect((await t.pass())?.told).toBe(3);
    const msgs = t.store.messagesOf(["tl:p1"]);
    expect(msgs.map((m) => m.text)).toEqual([
      `3 new follow-ups:\n${lineOf(a, "t0")}\n${lineOf(b, "t1")}\n${lineOf(c, "t2")}`,
    ]);
    expect((await t.pass())?.told).toBe(0);
    expect(t.store.messagesOf(["tl:p1"])).toHaveLength(1);
    t.store.close();
  });

  test("two projects get one message each", async () => {
    const t = setup();
    const [a = -1, b = -1] = t.seed(2, "c1", "A-1");
    const [c = -1, d = -1] = t.seed(2, "c2", "A-2");
    await t.pass();
    const text = (ids: number[], card: string) =>
      `2 new follow-ups:\n${ids.map((id, i) => lineOf(id, `t${i}`).replace("card A-1", `card ${card}`)).join("\n")}`;
    expect(t.store.messagesOf(["tl:p1"]).map((m) => m.text)).toEqual([text([a, b], "A-1")]);
    expect(t.store.messagesOf(["tl:p2"]).map((m) => m.text)).toEqual([text([c, d], "A-2")]);
    t.store.close();
  });

  test("the store takes mixed entries, returns the new count, and sends nothing for none", () => {
    const t = setup();
    const [told = -1, closed = -1, a = -1, b = -1] = t.seed(4);
    t.store.recordFollowupTell("p1", told, "earlier");
    t.store.dropFollowup("c1", closed, "no");
    const entries = [told, closed, a, b].map((id) => ({ id, line: `L${id}` }));
    expect(t.store.recordFollowupTellDigest("p1", entries)).toBe(2);
    const msgs = t.store.messagesOf(["tl:p1"]);
    expect(msgs.map((m) => m.text)).toEqual(["earlier", `2 new follow-ups:\nL${a}\nL${b}`]);
    const db = new Database(t.path, { readonly: true });
    const rows = db
      .query("SELECT followup_id, message_id FROM followup_tells ORDER BY followup_id")
      .all();
    db.close();
    expect(rows).toEqual([
      { followup_id: told, message_id: msgs[0]?.id },
      { followup_id: a, message_id: msgs[1]?.id },
      { followup_id: b, message_id: msgs[1]?.id },
    ]);
    expect(t.store.recordFollowupTellDigest("p1", entries)).toBe(0);
    expect(t.store.messagesOf(["tl:p1"])).toHaveLength(2);
    t.store.close();
  });

  test("a tell row insert that throws rolls back, is reported, and the next pass tells all", async () => {
    const t = setup();
    const ids = t.seed(3);
    const db = new Database(t.path);
    db.run(
      `CREATE TRIGGER no_third BEFORE INSERT ON followup_tells WHEN NEW.followup_id = ${ids[2]}
       BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    const f = await t.pass();
    expect(f?.told).toBe(0);
    expect(f?.failed.map((x) => x.card)).toEqual(["follow-ups of c1"]);
    expect(t.store.messagesOf(["tl:p1"])).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM followup_tells").get()).toEqual({ n: 0 });
    db.run("DROP TRIGGER no_third");
    db.close();
    expect((await t.pass())?.told).toBe(3);
    expect(t.store.messagesOf(["tl:p1"])).toHaveLength(1);
    t.store.close();
  });

  test("one new among a told and a dropped follow-up gets the single text", async () => {
    const t = setup();
    const [told = -1, closed = -1, fresh = -1] = t.seed(3);
    expect(t.store.recordFollowupTell("p1", told, "earlier")).toBe(true);
    t.store.dropFollowup("c1", closed, "no");
    expect((await t.pass())?.told).toBe(1);
    expect(t.store.messagesOf(["tl:p1"]).map((m) => m.text)).toEqual([
      "earlier",
      lineOf(fresh, "t2"),
    ]);
    t.store.close();
  });

  test("two new among a told and a dropped follow-up name only the two new", async () => {
    const t = setup();
    const [told = -1, closed = -1, a = -1, b = -1] = t.seed(4);
    t.store.recordFollowupTell("p1", told, "earlier");
    t.store.dropFollowup("c1", closed, "no");
    expect((await t.pass())?.told).toBe(2);
    expect(t.store.messagesOf(["tl:p1"]).map((m) => m.text)).toEqual([
      "earlier",
      `2 new follow-ups:\n${lineOf(a, "t2")}\n${lineOf(b, "t3")}`,
    ]);
    t.store.close();
  });

  test("an ack of the digest stops the owner reminder; without it each open one is named", async () => {
    for (const ack of [true, false]) {
      const t = setup();
      const ids = t.seed(3);
      await t.pass();
      t.store.dropFollowup("c1", ids[2] ?? -1, "no");
      const msg = t.store.messagesOf(["tl:p1"])[0];
      if (ack) expect(t.store.ackMessages([msg?.id ?? -1], ["tl:p1"]).ok).toBe(true);
      t.clock.advance(24 * 60 * 60 * 1000 + 1);
      const f = await t.pass();
      const texts = t.store.messagesOf(["em"]).map((m) => m.text);
      if (ack) {
        expect(f?.ownerTold).toBe(0);
        expect(texts).toEqual([]);
      } else {
        expect(f?.ownerTold).toBe(2);
        expect(texts.some((x) => x.includes(`follow-up ${ids[0]} `))).toBe(true);
        expect(texts.some((x) => x.includes(`follow-up ${ids[1]} `))).toBe(true);
        expect(texts.some((x) => x.includes(`follow-up ${ids[2]} `))).toBe(false);
      }
      t.store.close();
    }
  });
});
