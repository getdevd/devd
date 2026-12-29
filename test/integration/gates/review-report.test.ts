/**
 * `devd review report`: the stored rows of a card, as the lead reads them at the cap. A
 * store seeded through the real `Store`, the real entry point, no git and no reviewer.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { type NewReviewVerdict, Store } from "../../../src/core/store.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";

const CARD = "A-1";
const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
};
const TEXT = `Goal.

## Acceptance criteria
C1 | kind: pre-merge | assert: a
C2 | kind: pre-merge | assert: b

## Decided
* D1 | scope: any | topic: t | reason: r
`;

const f = (id: string | null, over: object = {}) => ({
  ...(id === null ? {} : { id }),
  severity: "major",
  file: "src/a.ts",
  line: 3,
  problem: `problem ${id}`,
  fix: "fix it",
  criterion_ref: null,
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
  disposition: "blocking",
  ...over,
});
const OVERRIDE = { decided_ref: "D1", evidence: "fails on zero" };
const verdict = (round: number, findings: object[]): NewReviewVerdict => ({
  card_id: CARD,
  base_commit: "b".repeat(40),
  head_tree: `tree-${round}`,
  round,
  verdict: "FAIL",
  findings: JSON.stringify(findings),
});

function rig() {
  const clock = new FakeClock(1_000);
  const home = homeWith(config);
  const dbPath = join(home, ".devd", "devd.db");
  function withStore<T>(fn: (s: Store) => T): T {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return fn(opened.value);
    } finally {
      opened.value.close();
    }
  }
  withStore((s) =>
    s.saveCardText({
      card_id: LinearId.parse(CARD),
      connection: "one",
      title: "t",
      description: TEXT,
      saved_at: 1,
    }),
  );
  /** Replaces the saved card text, as an edit of the card would. */
  const setText = (description: string) =>
    withStore((s) =>
      s.saveCardText({
        card_id: LinearId.parse(CARD),
        connection: "one",
        title: "t",
        description,
        saved_at: 2,
      }),
    );
  const report = (...flags: string[]) =>
    run(["review", "report", "--card", CARD, "--project", "p1", ...flags], {
      home,
      clock,
      env: { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" },
    });
  /** Every row of every table, as text. */
  function dump(): string {
    const db = new Database(dbPath, { readonly: true });
    try {
      const tables = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .all();
      return JSON.stringify(
        tables.map((t) => [t.name, db.query(`SELECT * FROM "${t.name}"`).all()]),
      );
    } finally {
      db.close();
    }
  }
  return { withStore, report, dump, setText };
}

describe("devd review report", () => {
  test("the inferred project supplies the Decided entries from its saved connection", async () => {
    const clock = new FakeClock(1000);
    const home = homeWith({
      connections: { one: config.connections.one, two: { ...config.connections.one, team: "B" } },
      projects: { p1: config.projects.p1, p2: { repo: "/r/o/two", connection: "two" } },
    });
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.insertSession({
      session_id: "s1",
      name: "tl:p2",
      role: "tl",
      card_id: null,
      project: "p2",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: 1,
    });
    for (const [connection, description] of [
      ["one", "No decisions"],
      ["two", TEXT],
    ]) {
      store.saveCardText({
        card_id: LinearId.parse(CARD),
        connection: connection ?? "",
        title: "t",
        description: description ?? "",
        saved_at: 1,
      });
    }
    store.recordReviewVerdict(verdict(1, [f("F1")]));
    store.recordFindingReply({
      card: CARD,
      finding: "F1",
      kind: "decided-by",
      ref: "D1",
      reason: null,
      expected_row: 1,
    });
    store.close();
    const result = await run(["review", "report", "--card", CARD, "--json"], {
      home,
      clock,
      env: { DEVD_SESSION_ID: "s1", DEVD_SESSION_SECRET: "test-secret" },
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).decided).toEqual([{ id: "F1", decided_ref: "D1" }]);
  });

  test("prints the ranked survivors, the waived and every override, and writes nothing", async () => {
    const t = rig();
    t.withStore((s) => {
      s.recordReviewVerdict(
        verdict(1, [
          f("F1", { severity: "blocker", criterion_ref: "C1" }),
          f("F2", OVERRIDE),
          f("F3", OVERRIDE),
          f("F4", OVERRIDE),
        ]),
      );
      s.recordReviewVerdict(
        verdict(2, [
          f("F1", { severity: "blocker", criterion_ref: "C1" }),
          f("F2", { ...OVERRIDE, disposition: "widened" }),
          f("F2", OVERRIDE),
          f("F3", OVERRIDE),
          f("F5", { disposition: "parked" }),
        ]),
      );
      s.recordReviewVerdict(
        verdict(3, [
          f("F1", { severity: "blocker", criterion_ref: "C1" }),
          f("F2", OVERRIDE),
          f("F3", OVERRIDE),
        ]),
      );
      s.waiveFinding({
        card: CARD,
        finding: "F3",
        reason: "tolerable",
        caller_role: "tl",
        session_id: null,
      });
    });
    const before = t.dump();
    const res = await t.report();
    expect(res.code).toBe(0);
    const lines = res.out.trimEnd().split("\n");
    expect(lines[0]).toBe("A-1: 3 reviews, fix-round cap 9, 2 surviving blocking finding(s)");
    expect(lines[1]).toBe("1. F1 blocker src/a.ts:3 problem F1");
    expect(lines[2]).toBe("2. F2 major src/a.ts:3 problem F2");
    expect(lines[3]).toBe("   decided-overridden D1, widened-held 1");
    expect(res.out).toContain("F3 waived by tl: tolerable");
    // F4 was omitted after review 1, F3 is waived, F2 survives: all three keep an override.
    const overrides = lines.filter((l) => l.startsWith("override "));
    expect(overrides).toContain("override F4 review 1 D1: fails on zero");
    expect(overrides).toContain("override F3 review 3 D1: fails on zero");
    expect(overrides.filter((l) => l.startsWith("override F2 "))).toHaveLength(3);
    expect(res.out).toContain("parked 1: F5");
    expect(t.dump()).toBe(before);

    const js = JSON.parse((await t.report("--json")).out);
    expect(js.reviews).toBe(3);
    expect(js.surviving.map((x: { id: string }) => x.id)).toEqual(["F1", "F2"]);
    expect(js.waived).toMatchObject([{ id: "F3", by: "tl", reason: "tolerable" }]);
    expect(t.dump()).toBe(before);
  });

  test("a card with no review rows prints the header only", async () => {
    const t = rig();
    const res = await t.report();
    expect(res.code).toBe(0);
    expect(res.out).toBe("A-1: 0 reviews, fix-round cap 9, 0 surviving blocking finding(s)\n");
    const js = JSON.parse((await t.report("--json")).out);
    expect(js).toMatchObject({ reviews: 0, surviving: [], parked: [], decided: [] });
  });

  test("legacy ids with the same rank order by row and position, before F ids", async () => {
    const t = rig();
    t.withStore((s) => {
      s.recordReviewVerdict(verdict(1, [f("F3"), f("FL7x2"), f("FL7x1")]));
    });
    const js = JSON.parse((await t.report("--json")).out);
    const ids = js.surviving.map((x: { id: string }) => x.id);
    expect(ids).toEqual(["FL7x1", "FL7x2", "F3"]);
  });

  test("a decided-by reply counts only while its Decided entry exists", async () => {
    const t = rig();
    t.withStore((s) => {
      s.recordReviewVerdict(verdict(1, [f("F1")]));
      s.recordFindingReply({
        card: CARD,
        finding: "F1",
        kind: "decided-by",
        ref: "D1",
        reason: null,
        expected_row: 1,
      });
    });
    const js = JSON.parse((await t.report("--json")).out);
    expect(js.surviving).toEqual([]);
    expect(js.decided).toEqual([{ id: "F1", decided_ref: "D1" }]);
    // The entry is removed from the card, with no new review row: the finding survives again.
    t.setText(TEXT.replace(/\* D1 .*\n/, ""));
    const removed = JSON.parse((await t.report("--json")).out);
    expect(removed.surviving.map((x: { id: string }) => x.id)).toEqual(["F1"]);
    expect(removed.decided).toEqual([]);
    // The scope no longer covers the finding's file: the same.
    t.setText(TEXT.replace("scope: any", "scope: docs/**"));
    const moved = JSON.parse((await t.report("--json")).out);
    expect(moved.surviving.map((x: { id: string }) => x.id)).toEqual(["F1"]);
  });
});
