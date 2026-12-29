/**
 * A TL waives a disputed, looping finding only with a disproof that ran. The waiver stays
 * `pending`, and does not count toward a PASS, until the re-check keeps it.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import {
  type CardRow,
  MIGRATIONS,
  type NewReviewVerdict,
  Store,
  type WaiveFindingInput,
} from "../../../src/core/store.ts";
import { priorFindings, type StoredFinding } from "../../../src/gates/review/lineage.ts";
import { settle } from "../../../src/gates/review/settle.ts";
import { buildReport } from "../../../src/metrics/report.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = "A-1";
const BASE = "b".repeat(40);
const TREE = "c".repeat(40);
const F1 = {
  id: "F1",
  severity: "blocker",
  file: "src/a.ts",
  line: 3,
  problem: "p",
  fix: "f",
  disposition: "blocking",
};
const fail = (round: number): NewReviewVerdict => ({
  card_id: CARD,
  base_commit: BASE,
  head_tree: TREE,
  round,
  verdict: "FAIL",
  findings: JSON.stringify([F1]),
});

/** A store with `rounds` FAIL rows listing F1, and a disputed reply when `disputed`. */
function fixture(rounds = 2, disputed = true) {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const s = opened.value;
  // A base without the re-check fails here, by assertion.
  expect(s.recheckWaiver).toBeDefined();
  for (let r = 1; r <= rounds; r++) s.recordReviewVerdict(fail(r));
  if (disputed) {
    s.recordFindingReply({
      card: CARD,
      finding: "F1",
      kind: "disputed",
      ref: null,
      reason: "wrong",
      expected_row: rounds,
    });
  }
  return s;
}

const TL: WaiveFindingInput = {
  card: CARD,
  finding: "F1",
  reason: "disproved",
  caller_role: "tl",
  session_id: "s1",
  evidence: "src/a.ts:3 foo",
  check_cmd: "grep -n foo src/a.ts",
  check_output: "no match",
  check_exit: 0,
};

/**
 * The outcome the gate decides when the reviewer lists F1 again: its `settle` call, with the
 * prior findings read from the card's rows and the waivers that count.
 */
function outcome(s: Store, ids: readonly string[] = ["F1"]) {
  const prior = priorFindings(
    s.reviewVerdictsForCard(CARD),
    s.findingWaiversForCard(CARD),
    s.findingRepliesForCard(CARD),
  );
  const again = (id: string): StoredFinding => ({
    id,
    severity: "blocker",
    file: "src/a.ts",
    line: 3,
    problem: "p",
    fix: "f",
    disposition: "blocking",
    prior_ref: id,
    criterion_ref: null,
    decided_ref: null,
    caused_by_fix: false,
    unrequested_edit: false,
    evidence: null,
    also: [],
  });
  const settled = settle({
    card: CARD,
    round: 3,
    findings: ids.map(again),
    decided: [],
    criteria: [],
    prior,
    changedPaths: [],
  });
  // The waived PASS row is a carried row, so `reviewVerdictsForCard` leaves it out.
  const passRows = s.latestReviewVerdictForCard(CARD)?.verdict === "PASS" ? 1 : 0;
  return {
    verdict: settled.verdict,
    blocks: settled.findings.some((f) => f.disposition === "blocking"),
    passed: s.reviewPassed(CARD, BASE, TREE),
    passRows,
  };
}

const rawRows = (s: Store) => s.eventsOfKind("review.finding-waived").map((e) => e.data);

describe("a TL waiver with a disproof", () => {
  test("is stored pending with its evidence, and the event holds the evidence", () => {
    const s = fixture();
    expect(s.waiveFinding(TL)).toEqual({ kind: "waived", passed: null });
    expect(rawRows(s)).toMatchObject([
      { evidence: "src/a.ts:3 foo", recheck: "pending", by: "tl" },
    ]);
    // The counting list leaves it out; the recheck makes it show with its stored fields.
    expect(s.findingWaiversForCard(CARD)).toEqual([]);
    expect(s.recheckWaiver(CARD, "F1", true).kind).toBe("rechecked");
    expect(s.findingWaiversForCard(CARD)).toMatchObject([
      {
        evidence: "src/a.ts:3 foo",
        check_cmd: "grep -n foo src/a.ts",
        check_output: "no match",
        recheck: "kept",
      },
    ]);
  });

  test("the owner form stores the four fields null and passes at once", () => {
    const s = fixture(2, false);
    const res = s.waiveFinding({ ...TL, caller_role: null, session_id: null });
    expect(res).toMatchObject({ kind: "waived", passed: { head_tree: TREE } });
    expect(s.findingWaiversForCard(CARD)).toMatchObject([
      { evidence: null, check_cmd: null, check_output: null, recheck: null, by: "owner" },
    ]);
    expect(rawRows(s)[0]).not.toHaveProperty("evidence");
    expect(outcome(s)).toEqual({ verdict: "PASS", passed: true, blocks: false, passRows: 1 });
  });
});

describe("a TL waiver is refused with no row", () => {
  const refused: [string, () => Store, Partial<WaiveFindingInput>, string][] = [
    ["no disputed reply", () => fixture(2, false), {}, "no disputed reply"],
    ["a finding listed once", () => fixture(1), {}, "listed in fewer than 2 rounds"],
    ["nonsense evidence", fixture, { evidence: "nonsense" }, "evidence is malformed"],
    ["a blank quote", fixture, { evidence: "src/a.ts:3  " }, "evidence is malformed"],
    ["check_exit 1", fixture, { check_exit: 1 }, "the check failed"],
    ["check_exit null", fixture, { check_exit: null }, "the check failed"],
    ["output with the quote", fixture, { check_output: "3: foo" }, "evidence does not disprove"],
    ["no evidence", fixture, { evidence: undefined }, "needs evidence"],
    ["no check_cmd", fixture, { check_cmd: undefined }, "needs evidence"],
    ["no check_output", fixture, { check_output: undefined }, "the check failed"],
    ["no check_exit", fixture, { check_exit: undefined }, "the check failed"],
    ["an Engineer", fixture, { caller_role: "engineer" }, "an Engineer cannot waive"],
  ];
  for (const [name, make, patch, why] of refused) {
    test(name, () => {
      const s = make();
      const res = s.waiveFinding({ ...TL, ...patch });
      expect(res).toMatchObject({ kind: "refused", why: expect.stringContaining(why) });
      expect(rawRows(s)).toEqual([]);
      expect(s.eventsOfKind("review.waiver-rechecked")).toEqual([]);
      expect(s.recheckWaiver(CARD, "F1", true).kind).toBe("refused");
    });
  }
});

describe("the re-check", () => {
  test("pending: the card still fails and no waived PASS row exists", () => {
    const s = fixture();
    s.waiveFinding(TL);
    expect(outcome(s)).toEqual({ verdict: "FAIL", passed: false, blocks: true, passRows: 0 });
  });

  test("kept: the card passes with the waived PASS row, and a second re-check is refused", () => {
    const s = fixture();
    s.waiveFinding(TL);
    const res = s.recheckWaiver(CARD, "F1", true);
    expect(res).toMatchObject({ kind: "rechecked", passed: { head_tree: TREE } });
    expect(outcome(s)).toEqual({ verdict: "PASS", passed: true, blocks: false, passRows: 1 });
    expect(s.eventsOfKind("review.waiver-rechecked").map((e) => e.data)).toMatchObject([
      { card: CARD, finding: "F1", kept: true },
    ]);
    expect(s.recheckWaiver(CARD, "F1", false).kind).toBe("refused");
    expect(s.eventsOfKind("review.waiver-rechecked")).toHaveLength(1);
    expect(s.eventsOfKind("review.waived-pass")).toHaveLength(1);
  });

  test("removed: the card still fails and the finding blocks", () => {
    const s = fixture();
    s.waiveFinding(TL);
    expect(s.recheckWaiver(CARD, "F1", false)).toEqual({ kind: "rechecked", passed: null });
    expect(outcome(s)).toEqual({ verdict: "FAIL", passed: false, blocks: true, passRows: 0 });
    expect(s.eventsOfKind("review.waiver-rechecked").map((e) => e.data)).toMatchObject([
      { kept: false },
    ]);
    // A removed waiver cannot be re-checked again, and the refusal adds no event.
    expect(s.recheckWaiver(CARD, "F1", true).kind).toBe("refused");
    expect(s.recheckWaiver(CARD, "F1", false).kind).toBe("refused");
    expect(s.eventsOfKind("review.waiver-rechecked")).toHaveLength(1);
    // The removed waiver still holds the id: it cannot be waived again.
    expect(s.waiveFinding(TL)).toMatchObject({ kind: "refused" });
  });

  test("an owner waiver cannot be re-checked", () => {
    const s = fixture(2, false);
    s.waiveFinding({ ...TL, caller_role: null, session_id: null });
    expect(s.recheckWaiver(CARD, "F1", true).kind).toBe("refused");
    expect(s.eventsOfKind("review.waiver-rechecked")).toEqual([]);
  });
});

describe("the waiver columns migration", () => {
  test("a version 48 store keeps its owner waiver, with the new columns null", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path, { create: true, strict: true });
    for (const m of MIGRATIONS.filter((m) => m.version <= 48)) db.run(m.sql);
    db.run("PRAGMA user_version = 48");
    db.run(
      `INSERT INTO finding_waivers (card_id, finding_id, reason, by, session_id, at)
       VALUES ('A-1', 'F1', 'ruled', 'owner', NULL, 5)`,
    );
    for (const round of [1, 2]) {
      db.run(
        `INSERT INTO review_verdicts (card_id, base_commit, head_tree, round, verdict, findings, at,
          rebase_review) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
        [CARD, BASE, TREE, round, "FAIL", JSON.stringify([F1]), 5],
      );
    }
    db.close();
    const opened = Store.open(path, new FakeClock(5_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const s = opened.value;
    expect(s.findingWaiversForCard(CARD)).toMatchObject([
      {
        finding_id: "F1",
        by: "owner",
        evidence: null,
        check_cmd: null,
        check_output: null,
        recheck: null,
      },
    ]);
    // The migrated owner waiver counts: the gate settles the listed finding as not blocking.
    expect(outcome(s)).toMatchObject({ verdict: "PASS", blocks: false });
    s.close();
  });
});

describe("a card with two blocking findings", () => {
  const F2 = { ...F1, id: "F2" };
  function twoBlockers() {
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const s = opened.value;
    expect(s.recheckWaiver).toBeDefined();
    for (const round of [1, 2]) {
      s.recordReviewVerdict({ ...fail(round), findings: JSON.stringify([F1, F2]) });
    }
    s.recordFindingReply({
      card: CARD,
      finding: "F1",
      kind: "disputed",
      ref: null,
      reason: "wrong",
      expected_row: 2,
    });
    return s;
  }

  test("a kept TL waiver of one blocker leaves the card failing until the other is waived", () => {
    const s = twoBlockers();
    expect(s.waiveFinding(TL)).toEqual({ kind: "waived", passed: null });
    expect(s.recheckWaiver(CARD, "F1", true)).toEqual({ kind: "rechecked", passed: null });
    const events = s.eventsOfKind("review.waiver-rechecked").length;
    expect(s.recheckWaiver(CARD, "F1", true).kind).not.toBe("rechecked");
    expect(s.eventsOfKind("review.waiver-rechecked")).toHaveLength(events);
    // The gate settles both findings again: F1 stands waived and F2 still blocks.
    expect(outcome(s, ["F1", "F2"])).toMatchObject({ verdict: "FAIL", blocks: true });
    expect(s.reviewPassed(CARD, BASE, TREE)).toBe(false);
    expect(s.eventsOfKind("review.waived-pass")).toEqual([]);
    const owner = s.waiveFinding({ ...TL, finding: "F2", caller_role: null, session_id: null });
    expect(owner).toMatchObject({ kind: "waived", passed: { head_tree: TREE } });
    expect(s.reviewPassed(CARD, BASE, TREE)).toBe(true);
    expect(outcome(s, ["F1", "F2"])).toMatchObject({ verdict: "PASS", blocks: false });
  });

  test("a removed TL waiver of one blocker does not let the owner's waiver of the other pass", () => {
    const s = twoBlockers();
    s.waiveFinding(TL);
    expect(s.recheckWaiver(CARD, "F1", false).kind).toBe("rechecked");
    const owner = s.waiveFinding({ ...TL, finding: "F2", caller_role: null, session_id: null });
    expect(owner).toEqual({ kind: "waived", passed: null });
    expect(s.reviewPassed(CARD, BASE, TREE)).toBe(false);
    expect(outcome(s, ["F1", "F2"])).toMatchObject({ verdict: "FAIL", blocks: true });
  });
});

describe("the readers of the card's waivers", () => {
  const card = (): CardRow => ({
    card_id: CardId.parse(CARD),
    repo: "r",
    card_class: null,
    spawn_time: null,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  /** What `devd ship` lists, and what the scorecard counts, for the store as it is. */
  const readers = (s: Store) => {
    const events = s
      .eventsOfKind("review.finding-waived", "review.waiver-rechecked")
      .map((e) => ({ kind: e.kind, data: e.data }));
    const report = buildReport([card()], {}, new Map(), events);
    return {
      ship: s.findingWaiversForCard(CARD).map((w) => w.finding_id),
      // `devd ship` lands the key only when the review for it passed.
      eligible: s.reviewPassed(CARD, BASE, TREE),
      scorecard: report.cards[0]?.scorecard.waivers,
    };
  };

  test("a pending TL waiver is neither listed nor counted", () => {
    const s = fixture();
    s.waiveFinding(TL);
    expect(readers(s)).toEqual({ ship: [], eligible: false, scorecard: 0 });
  });

  test("a removed TL waiver is neither listed nor counted", () => {
    const s = fixture();
    s.waiveFinding(TL);
    s.recheckWaiver(CARD, "F1", false);
    expect(readers(s)).toEqual({ ship: [], eligible: false, scorecard: 0 });
  });

  test("a kept TL waiver and an owner waiver are listed and counted", () => {
    const kept = fixture();
    kept.waiveFinding(TL);
    kept.recheckWaiver(CARD, "F1", true);
    expect(readers(kept)).toEqual({ ship: ["F1"], eligible: true, scorecard: 1 });
    const owner = fixture(2, false);
    owner.waiveFinding({ ...TL, caller_role: null, session_id: null });
    expect(readers(owner)).toEqual({ ship: ["F1"], eligible: true, scorecard: 1 });
  });
});

describe("devd metrics and a TL waiver", () => {
  /** The waiver count `devd metrics --json` prints for the card, through the real entry point. */
  async function printed(home: string): Promise<unknown> {
    let out = "";
    const deps = depsFor(
      { home, clock: new FakeClock(1_000) },
      (t) => {
        out += t;
      },
      () => {},
    );
    expect(await main(["metrics", "--json"], deps)).toBe(0);
    const card = JSON.parse(out).cards.find((c: { card_id: string }) => c.card_id === CARD);
    return card?.scorecard.waivers;
  }
  const withStore = (home: string, f: (s: Store) => void) => {
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    f(opened.value);
    opened.value.close();
  };

  test("the count stays 0 while the waiver is pending and becomes 1 once it is kept", async () => {
    const home = tempDir();
    withStore(home, (s) => {
      s.upsertCard({
        card_id: CardId.parse(CARD),
        repo: "r",
        card_class: null,
        spawn_time: null,
        merge_time: null,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      });
      for (const r of [1, 2]) s.recordReviewVerdict(fail(r));
      s.recordFindingReply({
        card: CARD,
        finding: "F1",
        kind: "disputed",
        ref: null,
        reason: "wrong",
        expected_row: 2,
      });
      s.waiveFinding(TL);
    });
    expect(await printed(home)).toBe(0);
    withStore(home, (s) => s.recheckWaiver(CARD, "F1", true));
    expect(await printed(home)).toBe(1);
  });
});
