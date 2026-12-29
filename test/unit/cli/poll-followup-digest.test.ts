import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const conn = (env: string): Connection => ({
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
const config = {
  connections: { c1: conn("K1"), c2: conn("K2") },
  projects: {
    p1: { repo: "o/one", connection: "c1" },
    p2: { repo: "o/two", connection: "c2" },
  },
} satisfies Config;

function setup() {
  const path = join(tempDir(), "d.db");
  const clock = new FakeClock(1_000);
  const open = () => {
    const res = Store.open(path, clock);
    if (!res.ok) throw new Error(res.error.kind);
    return res.value;
  };
  const { factory } = fakeFactory({ c1: new FakeTracker(STATES), c2: new FakeTracker(STATES) });
  const pass = async (store: Store) => {
    const report = await pollOnce({
      store,
      clock,
      config,
      env: { K1: "k", K2: "k" },
      tracker: factory,
    });
    return report.projects;
  };
  return { path, open, pass, clock };
}

const lineOf = (id: number, card: string, text: string, state = "done") =>
  `follow-up ${id} on card ${card} (card is ${state}): ${text}. End it with devd followup drop ${id} --reason <text>, or file it as a card.`;

function seed(s: Store, conn_: string, n: number, card = "A-1") {
  const ids: number[] = [];
  for (let i = 0; i < n; i++) ids.push(s.addFollowup(conn_, card, `t${i}`));
  s.appendEvent("card.done", { card, session: "x" });
  return ids;
}

describe("poll follow-up digest", () => {
  test("one follow-up gets today's text", async () => {
    const t = setup();
    const s = t.open();
    const a = seed(s, "c1", 1)[0] ?? -1;
    await t.pass(s);
    expect(s.messagesOf(["tl:p1"]).map((m) => m.text)).toEqual([lineOf(a, "A-1", "t0")]);
    s.close();
  });

  test("three follow-ups make one message with one shared id, and a second pass adds none", async () => {
    const t = setup();
    const s = t.open();
    const ids = seed(s, "c1", 3);
    const told = (await t.pass(s))[0]?.followups.told;
    expect(told).toBe(3);
    const msgs = s.messagesOf(["tl:p1"]);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.text).toBe(
      `3 new follow-ups:\n${ids.map((id, i) => lineOf(id, "A-1", `t${i}`)).join("\n")}`,
    );
    const db = new Database(t.path, { readonly: true });
    const rows = z
      .array(z.strictObject({ followup_id: z.number(), message_id: z.number() }))
      .parse(db.query("SELECT followup_id, message_id FROM followup_tells").all());
    db.close();
    expect(rows.map((r) => r.followup_id).sort((x, y) => x - y)).toEqual(ids);
    expect(rows.map((r) => r.message_id)).toEqual(ids.map(() => msgs[0]?.id ?? -1));
    s.close();
    const again = t.open(); // a new Store handle; the fresh process is in test/integration/cli/poll-followup-fresh-process.test.ts
    expect((await t.pass(again))[0]?.followups.told).toBe(0);
    expect(again.messagesOf(["tl:p1"])).toHaveLength(1);
    again.close();
  });

  test("each project's TL gets only its own follow-ups", async () => {
    const t = setup();
    const s = t.open();
    const own1 = seed(s, "c1", 2, "A-1");
    const own2 = seed(s, "c2", 2, "A-2");
    await t.pass(s);
    const digest = (ids: number[], card: string) =>
      `2 new follow-ups:\n${ids.map((id, i) => lineOf(id, card, `t${i}`)).join("\n")}`;
    expect(s.messagesOf(["tl:p1"]).map((m) => m.text)).toEqual([digest(own1, "A-1")]);
    expect(s.messagesOf(["tl:p2"]).map((m) => m.text)).toEqual([digest(own2, "A-2")]);
    s.close();
  });

  test("the owner tell stays one message per follow-up", async () => {
    const t = setup();
    const s = t.open();
    const ids = seed(s, "c1", 2);
    await t.pass(s);
    t.clock.advance(24 * 60 * 60 * 1000 + 1);
    const p = await t.pass(s);
    expect(p[0]?.followups.ownerTold).toBe(2);
    expect(s.messagesOf(["em"])).toHaveLength(ids.length);
    s.close();
  });

  test("a failing line is reported with its id and the rest still go", async () => {
    const t = setup();
    const s = t.open();
    const a = s.addFollowup("c1", "A-1", "x");
    const b = s.addFollowup("c1", "A-2", "y");
    const c = s.addFollowup("c1", "A-3", "z");
    for (const card of ["A-1", "A-2", "A-3"]) s.appendEvent("card.done", { card, session: "x" });
    const events = s.cardEvents.bind(s);
    s.cardEvents = (card: string) => {
      if (card === "A-2") throw new Error("bad line");
      return events(card);
    };
    const f = (await t.pass(s))[0]?.followups;
    expect(f?.told).toBe(2);
    expect(f?.failed).toEqual([{ card: `follow-up ${b}`, detail: "bad line" }]);
    expect(s.messagesOf(["tl:p1"]).map((m) => m.text)).toEqual([
      `2 new follow-ups:\n${lineOf(a, "A-1", "x")}\n${lineOf(c, "A-3", "z")}`,
    ]);
    s.close();
  });
});
