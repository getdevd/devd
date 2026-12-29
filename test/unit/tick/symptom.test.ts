import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Config, type Connection, loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store, type SymptomExec } from "../../../src/core/store.ts";
import { checkHolds } from "../../../src/tick/done.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;
const COMMIT = "a".repeat(40);
/**
 * The unit tier starts no process, so the query runs in this process on a read-only connection.
 * A query with the marker stands for one the child process kills at the limit; the real kill is
 * proved in test/integration/core/symptom-run.test.ts.
 */
const inProcess: SymptomExec = async (path, query, now) => {
  if (query.includes("4000000000000")) return { out: "", errText: "", code: null, killed: true };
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
const QUERY = "select count(*) from events where kind = 'sym.x' and at >= $now - 7200000";
const text = (query: string, today = 5) =>
  `## Why\n\nClass of failure: a thing.\n\n## Symptom\n\nquery: \`${query}\`\ntoday: ${today}\n`;

function rig(extra: Config["tick"] = undefined) {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.symptomExec = inProcess;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
    ...(extra === undefined ? {} : { tick: extra }),
  };
  const ctx = (): TickCtx => {
    const never = async (): Promise<never> => {
      throw new Error("no such call");
    };
    return {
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
    };
  };
  const pass = async () => {
    const mod = await import("../../../src/tick/rules.ts");
    await tickProject("p", ctx(), mod.produceRules);
  };
  const land = (query = QUERY) => {
    fake.put("A-1", "Done", "fix", "", { project: "p" });
    store.saveCardText({
      card_id: "A-1",
      connection: "c",
      title: "fix",
      description: text(query),
      saved_at: clock.now(),
    });
    store.appendEvent("card.landed", { card: "A-1", connection: "c", commit: COMMIT });
    store.recordLanding(CardId.parse("A-1"), COMMIT);
    // The card's old PASS stays in the store: only the symptom hold keeps it out of Done.
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: COMMIT,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
  };
  const marks = (n: number) => {
    for (let i = 0; i < n; i++) store.appendEvent("sym.x", {});
  };
  const kinds = (k: string) => store.eventsOfKind(k);
  const todoMoves = () =>
    store.eventsOfKind("card.moved").filter((e) => e.data.cause === "symptom-unfallen");
  const blockers = () => store.listBlockers({ all: true }).map((b) => b.cause);
  return { clock, store, fake, pass, land, marks, kinds, todoMoves, blockers };
}

/** The spec check of a text, through a dynamic import so that a build without it still loads. */
async function symptomRefusal(store: Store, text: string) {
  const mod: {
    symptomRefusal?: (
      s: Store,
      t: string,
    ) => Promise<{ detail: string; cause: string; code: string } | null>;
  } = await import("../../../src/cli/review-spec.ts");
  expect(typeof mod.symptomRefusal).toBe("function");
  return (await mod.symptomRefusal?.(store, text)) ?? null;
}

describe("spec review reads the symptom", () => {
  test("a text with no symptom section is refused; a text with no failure line is not", async () => {
    const store = rig().store;
    const bad = await symptomRefusal(store, "## Why\n\nClass of failure: x.\n");
    expect(bad?.detail).toContain("no symptom");
    expect(await symptomRefusal(store, "## Goal\n\nA doc.\n")).toBeNull();
  });
  test("each fault is refused and named", async () => {
    const store = rig().store;
    store.appendEvent("sym.x", {});
    const cases: [string, string][] = [
      ["select count(*) from events", "$now"],
      ["select 0 + $now * 0", "returns 0"],
      ["insert into events (id, at, kind, data) values (1, $now, 'x', '{}')", "readonly"],
      ["select 1 + $now * 0 union all select 2", "2 rows"],
      [
        "with r(n) as (select 1 union all select n + 1 from r where n < 4000000000000) select count(*) + $now * 0 from r",
        "past 5000 ms",
      ],
    ];
    for (const [query, word] of cases) {
      const r = await symptomRefusal(store, text(query));
      expect(r?.detail).toContain(word);
    }
    expect(await symptomRefusal(store, text(QUERY))).toBeNull();
    const refused = await symptomRefusal(store, "## Why\n\nClass of failure: x.\n");
    expect(refused).toMatchObject({ cause: "spec-review.symptom", code: "bad-symptom" });
  }, 20_000);
});

describe("the symptom is read at landing and again later", () => {
  test("one baseline, no check at 23 hours, one check at 25 hours", async () => {
    const r = rig();
    r.marks(5);
    r.land();
    for (let i = 0; i < 11; i++) await r.pass();
    expect(r.kinds("card.symptom-read").map((e) => e.data.before)).toEqual([5]);
    r.clock.advance(23 * HOUR);
    await r.pass();
    expect(r.kinds("card.symptom-checked")).toHaveLength(0);
    r.clock.advance(2 * HOUR);
    await r.pass();
    await r.pass();
    const checked = r.kinds("card.symptom-checked");
    expect(checked).toHaveLength(1);
    expect(checked[0]?.data).toMatchObject({ before: 5, after: 0, result: "fell" });
    expect(r.todoMoves()).toHaveLength(0);
  });

  test("tick.symptom_hours of 1 moves the check to 1 hour", async () => {
    const r = rig({ symptom_hours: 1 });
    r.marks(2);
    // The window of the query is no longer than the hours, so the hours decide.
    r.land(QUERY.replace("7200000", "3600000"));
    await r.pass();
    r.clock.advance(HOUR - 60_000);
    await r.pass();
    expect(r.kinds("card.symptom-checked")).toHaveLength(0);
    r.clock.advance(120_000);
    await r.pass();
    expect(r.kinds("card.symptom-checked")).toHaveLength(1);
  });

  test("a number that has not fallen reopens the card once and holds it", async () => {
    const r = rig();
    r.marks(5);
    r.land();
    await r.pass();
    r.clock.advance(25 * HOUR);
    r.marks(5);
    await r.pass();
    expect(r.kinds("card.symptom-checked")[0]?.data).toMatchObject({
      before: 5,
      after: 5,
      result: "not-fell",
    });
    expect(r.todoMoves()).toHaveLength(1);
    expect(r.fake.cards.get("A-1")?.state.name).toBe("Todo");
    const comment = r.fake.comments.map((c) => c.body).join("\n");
    expect(comment).toContain(QUERY);
    expect(comment).toContain("before: 5");
    expect(comment).toContain("after: 5");
    const noDone = () => r.store.eventsOfKind("card.moved").filter((e) => e.data.state === "done");
    for (let i = 0; i < 10; i++) await r.pass();
    expect(r.fake.cards.get("A-1")?.state.name).toBe("Todo");
    expect(noDone()).toHaveLength(0);
    r.store.appendEvent("card.finished", { card: "A-1", connection: "c" });
    for (let i = 0; i < 10; i++) await r.pass();
    expect(r.fake.cards.get("A-1")?.state.name).toBe("Todo");
    expect(r.store.eventsOfKind("card.moved").filter((e) => e.data.state === "done")).toHaveLength(
      0,
    );
    expect(checkHolds(r.store, "A-1", COMMIT)).toBe(false);
  });

  test("a second not-fell opens one blocker and moves nothing", async () => {
    const r = rig();
    r.marks(5);
    r.land();
    await r.pass();
    r.clock.advance(25 * HOUR);
    r.marks(5);
    await r.pass();
    r.fake.put("A-1", "Done", "fix", "", { project: "p" });
    r.store.appendEvent("card.landed", { card: "A-1", connection: "c", commit: "def" });
    await r.pass();
    r.clock.advance(25 * HOUR);
    r.marks(5);
    await r.pass();
    await r.pass();
    expect(r.todoMoves()).toHaveLength(1);
    expect(r.blockers()).toEqual(["symptom-unfallen.A-1"]);
  });

  test("a query that fails at the check opens one unreadable blocker and moves nothing", async () => {
    const r = rig();
    const broken = `select case when exists (select 1 from events where kind = 'sym.broke') then abs(-9223372036854775808) else count(*) end from events where kind = 'sym.x' and at >= $now - 7200000`;
    r.marks(3);
    r.land(broken);
    await r.pass();
    r.store.appendEvent("sym.broke", {});
    r.clock.advance(25 * HOUR);
    await r.pass();
    await r.pass();
    expect(r.kinds("card.symptom-checked")[0]?.data.result).toBe("unreadable");
    expect(r.blockers()).toEqual(["symptom-unreadable.A-1"]);
    expect(r.todoMoves()).toHaveLength(0);
  });
});

describe("the symptom setting and the connection", () => {
  test("tick.symptom_hours must be a positive number", () => {
    const dir = tempDir();
    for (const value of [0, -1, "x"]) {
      const file = join(dir, "config.json");
      writeFileSync(file, JSON.stringify({ tick: { symptom_hours: value } }));
      const loaded = loadConfig(file);
      expect(loaded.ok).toBe(false);
      expect(JSON.stringify(loaded)).toContain("symptom_hours");
    }
    const good = join(dir, "good.json");
    writeFileSync(good, JSON.stringify({ tick: { symptom_hours: 0.5 } }));
    expect(loadConfig(good).ok).toBe(true);
  });

  test("the query connection cannot write", async () => {
    const r = rig();
    r.marks(2);
    const before = r.store.eventsOfKind("sym.x").length;
    expect(typeof r.store.symptomRun).toBe("function");
    const run = await r.store.symptomRun?.("delete from events", NOW, 5000);
    expect(run?.ok).toBe(false);
    expect(r.store.eventsOfKind("sym.x")).toHaveLength(before);
  });
});
