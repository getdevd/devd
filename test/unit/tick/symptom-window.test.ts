/** The symptom check of a landing waits for the window of its query to pass. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store, type SymptomExec } from "../../../src/core/store.ts";
import { symptomHeld } from "../../../src/flow/accept.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;
const COMMIT = "a".repeat(40);
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;
const inProcess: SymptomExec = async (path, query, now) => {
  try {
    const db = new Database(path, { readonly: true });
    const rows = db.query(query).all({ $now: now });
    db.close();
    return {
      out: JSON.stringify(
        rows.map((r) => Object.values(z.record(z.string(), z.unknown()).parse(r))),
      ),
      errText: "",
      code: 0,
      killed: false,
    };
  } catch (e) {
    return { out: "", errText: String(e), code: 1, killed: false };
  }
};
const text = (query: string) =>
  `## Why\n\nClass of failure: a thing.\n\n## Symptom\n\nquery: \`${query}\`\ntoday: 5\n`;

function rig() {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.symptomExec = inProcess;
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx = (): TickCtx => ({
    config,
    env: { K: "k" },
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  const pass = async () => {
    const mod = await import("../../../src/tick/rules.ts");
    await tickProject("p", ctx(), mod.produceRules);
  };
  const land = (card: string, query: string) => {
    fake.put(card, "Done", "fix", "", { project: "p" });
    store.saveCardText({
      card_id: card,
      connection: "c",
      title: "fix",
      description: text(query),
      saved_at: clock.now(),
    });
    store.appendEvent("card.landed", { card, connection: "c", commit: COMMIT });
    store.recordLanding(CardId.parse(card), COMMIT);
  };
  const checks = (card: string) =>
    store.eventsOfKind("card.symptom-checked").filter((e) => e.data.card === card);
  const reopens = (card: string) =>
    store
      .eventsOfKind("card.moved")
      .filter((e) => e.data.card === card && e.data.cause === "symptom-unfallen");
  const blockers = () => store.listBlockers({ all: true }).map((b) => b.cause);
  return { clock, store, pass, land, checks, reopens, blockers };
}

/** Lands one card on a query, and returns the card's check and reopen counts at each step. */
async function exact(query: string, waitMs: number, marks = 3) {
  const out = process.env.SYMPTOM_WINDOW_OUT ?? join(tempDir(), "out.txt");
  const r = rig();
  for (let i = 0; i < marks; i++) r.store.appendEvent("sym.x", {});
  r.land("A-1", query);
  await r.pass();
  expect(r.store.eventsOfKind("card.symptom-read").map((e) => e.data.before)).toEqual([marks]);
  // The number stays equal, so a check that runs is a not-fell check.
  r.clock.advance(waitMs - 1);
  await r.pass();
  await r.pass();
  expect(r.checks("A-1")).toHaveLength(0);
  expect(r.reopens("A-1")).toHaveLength(0);
  r.clock.advance(1);
  await r.pass();
  await r.pass();
  expect(r.checks("A-1")).toHaveLength(1);
  expect(r.checks("A-1")[0]?.data).toMatchObject({
    before: marks,
    after: marks,
    result: "not-fell",
  });
  expect(r.reopens("A-1")).toHaveLength(1);
  expect(r.reopens("A-1")[0]?.data.state).toBe("todo");
  expect(r.blockers().filter((c) => c.startsWith("symptom-unfallen"))).toEqual([]);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${query}: checked at ${waitMs} ms, one reopen\n`, { flag: "a" });
}

const sub = (window: string) =>
  `select count(*) from events where kind = 'sym.x' and at >= $now - ${window}`;
const cases: [string, string, number][] = [
  ["a 14-day window in ms", sub("1209600000"), 14 * DAY],
  ["a 14-day window as a product", sub("14*86400000"), 14 * DAY],
  ["a product with spaces and parentheses", sub("(14 * 86400000)"), 14 * DAY],
  [
    "two windows: the longer one",
    `${sub("14*86400000")} and $now - 86400000 > 0 and $now - 3 * 86400000 > 0`,
    14 * DAY,
  ],
  ["a 1-day window", sub("86400000"), DAY],
  [
    "a $now that subtracts nothing",
    "select count(*) from events where kind = 'sym.x' and $now > 0",
    DAY,
  ],
  [
    "a subtraction in a string or a comment is not a window",
    `select count(*) from events where kind = 'sym.x' and '$now - 14*86400000' != '' and at >= $now - 86400000 /* $now - 30*86400000 */`,
    DAY,
  ],
];
for (const [name, query, wait] of cases)
  test(`${name}: no check one ms before ${wait / HOUR} h, one check and one reopen at it`, async () => {
    await exact(query, wait);
  });

test("a baseline that a replace wrote starts the window", async () => {
  const r = rig();
  r.land("A-1", sub("2*86400000"));
  r.store.appendEvent("sym.x", {});
  await r.pass();
  const landing = r.store.newestLandingLenient("A-1");
  r.clock.advance(3 * DAY);
  r.store.appendEvent("card.symptom-read", {
    card: "A-1",
    landing: landing?.id ?? 0,
    commit: COMMIT,
    query: sub("2*86400000"),
    before: 1,
    replaces: 0,
  });
  r.store.appendEvent("sym.x", {});
  r.clock.advance(2 * DAY - 1);
  await r.pass();
  expect(r.checks("A-1")).toHaveLength(0);
  r.clock.advance(1);
  await r.pass();
  expect(r.checks("A-1")).toHaveLength(1);
});

test("a stored not-fell check from before the window neither holds nor settles", async () => {
  const r = rig();
  r.land("A-1", sub("14*86400000"));
  r.store.appendEvent("sym.x", {});
  await r.pass();
  const read = r.store.eventWhere("card.symptom-read", { card: "A-1" }, "newest");
  r.clock.advance(25 * HOUR);
  r.store.appendEvent("card.symptom-checked", {
    card: "A-1",
    landing: Number(read?.data.landing),
    commit: COMMIT,
    before: 1,
    after: 1,
    result: "not-fell",
  });
  expect(symptomHeld(r.store, "A-1")).toBe(false);
  await r.pass();
  expect(r.checks("A-1")).toHaveLength(1);
  r.clock.advance(14 * DAY);
  r.store.appendEvent("sym.x", {});
  await r.pass();
  await r.pass();
  expect(r.checks("A-1")).toHaveLength(2);
  expect(r.reopens("A-1")).toHaveLength(1);
  expect(r.blockers().filter((c) => c.startsWith("symptom-unfallen"))).toEqual([]);
  expect(symptomHeld(r.store, "A-1")).toBe(true);
});

test("a replace after a mature not-fell check does not make the check early", async () => {
  const r = rig();
  r.land("A-1", sub("86400000"));
  r.store.appendEvent("sym.x", {});
  await r.pass();
  const read = r.store.eventWhere("card.symptom-read", { card: "A-1" }, "newest");
  r.clock.advance(25 * HOUR);
  r.store.appendEvent("card.symptom-checked", {
    card: "A-1",
    landing: Number(read?.data.landing),
    commit: COMMIT,
    before: 1,
    after: 1,
    result: "not-fell",
  });
  expect(symptomHeld(r.store, "A-1")).toBe(true);
  r.store.appendEvent("card.symptom-replaced", { card: "A-1", query: sub("30*86400000") });
  r.store.appendEvent("card.symptom-read", {
    card: "A-1",
    landing: Number(read?.data.landing),
    commit: COMMIT,
    query: sub("30*86400000"),
    before: 1,
    replaces: 0,
  });
  expect(symptomHeld(r.store, "A-1")).toBe(true);
});

test("a stored fell check is not run again", async () => {
  const r = rig();
  r.land("A-1", sub("14*86400000"));
  r.store.appendEvent("sym.x", {});
  await r.pass();
  const read = r.store.eventWhere("card.symptom-read", { card: "A-1" }, "newest");
  r.clock.advance(25 * HOUR);
  r.store.appendEvent("card.symptom-checked", {
    card: "A-1",
    landing: Number(read?.data.landing),
    commit: COMMIT,
    before: 1,
    after: 0,
    result: "fell",
  });
  r.clock.advance(15 * DAY);
  await r.pass();
  await r.pass();
  expect(r.checks("A-1")).toHaveLength(1);
  expect(r.reopens("A-1")).toHaveLength(0);
});
