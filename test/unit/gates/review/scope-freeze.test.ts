/**
 * Rule 7 (scope freeze) and rule 3b (an arbiter's answer sticks to its id), on `settle`
 * alone, and the stored `arbiter` field read back by `priorFindings` and `replyTargets`.
 */
import { describe, expect, test } from "bun:test";
import type { DecidedEntry } from "../../../../src/core/card-sections.ts";
import { FakeClock } from "../../../../src/core/clock.ts";
import { replyTargets, Store } from "../../../../src/core/store.ts";
import {
  type PriorFinding,
  priorFindings,
  type StoredFinding,
} from "../../../../src/gates/review/lineage.ts";
import { settle } from "../../../../src/gates/review/settle.ts";

const D1: DecidedEntry = { id: "D1", scope: "src/x/**", topic: "t", reason: "r" };
const FILE = "src/x/a.ts";

const f = (over: Partial<StoredFinding> = {}): StoredFinding => ({
  id: "F9",
  severity: "blocker",
  file: FILE,
  line: 10,
  problem: "p",
  fix: "f",
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: "add(1, 2) returns 0",
  also: [],
  disposition: "blocking",
  ...over,
});

const prior = (over: Partial<PriorFinding> = {}): PriorFinding => ({
  ...f({ id: "F1", evidence: null }),
  status: "open",
  first_round: 1,
  rounds: [1],
  row_id: 1,
  first_places: [{ file: FILE, line: 10 }],
  widened_count: 0,
  waiver: null,
  reply: null,
  ...over,
});

const run = (
  round: number,
  findings: StoredFinding[],
  over: Partial<Parameters<typeof settle>[0]> = {},
) =>
  settle({
    card: "A-1",
    round,
    findings,
    decided: [D1],
    criteria: [{ id: "C1", text: "one" }],
    prior: [],
    changedPaths: [FILE],
    ...over,
  });
const freezes = (r: ReturnType<typeof run>) =>
  r.events.filter((e) => e.kind === "review.finding-parked" && e.data.rule === "scope-freeze");

describe("scope freeze", () => {
  test("from review 3 a new blocker with a criterion and evidence is parked; at review 2 it blocks", () => {
    const r = run(3, [f()]);
    expect(r.findings.map((x) => x.disposition)).toEqual(["parked"]);
    expect(freezes(r)).toEqual([
      {
        kind: "review.finding-parked",
        data: { card: "A-1", round: 3, finding: "F9", rule: "scope-freeze" },
      },
    ]);
    expect(r.events.filter((e) => e.kind === "review.finding-parked")).toHaveLength(1);
    expect(r.verdict).toBe("PASS");
    const early = run(2, [f()]);
    expect(early.findings.map((x) => x.disposition)).toEqual(["blocking"]);
    expect(freezes(early)).toEqual([]);
    expect(early.verdict).toBe("FAIL");
  });

  test("at review 3 a fix-caused finding and a re-raise of a blocking or decided id are exempt", () => {
    const inside = run(3, [f({ caused_by_fix: true })]);
    expect(inside.findings.map((x) => [x.disposition, x.caused_by_fix])).toEqual([
      ["blocking", true],
    ]);
    expect(inside.verdict).toBe("FAIL");
    // The same claim on a file outside the change is dropped by rule 1, so the freeze parks it.
    const outside = run(3, [f({ caused_by_fix: true, file: "src/elsewhere.ts" })]);
    expect(outside.events.map((e) => e.kind)).toContain("review.claim-ignored");
    expect(outside.findings.map((x) => [x.disposition, x.caused_by_fix])).toEqual([
      ["parked", false],
    ]);
    expect(freezes(outside)).toHaveLength(1);
    const blocking = run(3, [f({ prior_ref: "F1" })], { prior: [prior()] });
    expect(blocking.findings.map((x) => x.disposition)).toEqual(["blocking"]);
    expect(blocking.verdict).toBe("FAIL");
    const decided = prior({ disposition: "decided", status: "decided", decided_ref: "D1" });
    const reopened = run(3, [f({ prior_ref: "F1" })], { prior: [decided] });
    expect(reopened.findings.map((x) => x.disposition)).toEqual(["blocking"]);
    expect([...freezes(blocking), ...freezes(reopened)]).toEqual([]);
  });

  test("an unrequested-edit finding is frozen too", () => {
    const r = run(3, [f({ unrequested_edit: true })]);
    expect(r.findings.map((x) => x.disposition)).toEqual(["parked"]);
  });

  test("a parked id re-raised at review 4 with evidence stays parked", () => {
    const parked = prior({ disposition: "parked", status: "parked" });
    const r = run(4, [f({ prior_ref: "F1" })], { prior: [parked] });
    expect(r.findings.map((x) => x.disposition)).toEqual(["parked"]);
    expect(freezes(r)).toHaveLength(1);
    expect(r.verdict).toBe("PASS");
  });
});

describe("rule 3b: the arbiter's answer sticks to its id", () => {
  const mark = (holds: boolean) => ({ holds, reason: "read the code", model: "m", round: 3 });

  test("a re-raise of an id the arbiter closed is decided, whatever its evidence", () => {
    const closed = prior({ disposition: "decided", status: "decided", arbiter: mark(false) });
    const r = run(4, [f({ prior_ref: "F1", evidence: "a new failing case" })], {
      prior: [closed],
    });
    expect(r.findings.map((x) => [x.disposition, x.decided_ref, x.arbiter])).toEqual([
      ["decided", null, mark(false)],
    ]);
    expect(r.verdict).toBe("PASS");
  });

  test("a re-raise of an id the arbiter held stays blocking and keeps the mark", () => {
    const held = prior({ arbiter: mark(true) });
    const r = run(4, [f({ prior_ref: "F1" })], { prior: [held] });
    expect(r.findings.map((x) => [x.disposition, x.arbiter])).toEqual([["blocking", mark(true)]]);
    expect(r.verdict).toBe("FAIL");
  });
});

describe("rows with and without the arbiter field", () => {
  test("both parse in priorFindings and replyTargets", () => {
    const opened = Store.open(":memory:", new FakeClock(1_000));
    if (!opened.ok) throw new Error("store");
    const s = opened.value;
    const old = { severity: "major", file: "a.ts", line: 1, problem: "p", fix: "f" };
    const marked = {
      ...f({ id: "F2", file: "b.ts" }),
      arbiter: { holds: true, reason: "real", model: "m", round: 2 },
    };
    const record = (round: number, findings: object[]) =>
      s.recordReviewVerdict({
        card_id: "A-1",
        base_commit: "b",
        head_tree: `t${round}`,
        round,
        verdict: "FAIL",
        findings: JSON.stringify(findings),
      });
    record(1, [old]);
    record(2, [{ ...old, id: "FL1x1" }, marked]);
    const rows = s.reviewVerdictsForCard("A-1");
    const found = priorFindings(rows);
    expect(found.map((p) => [p.id, p.arbiter])).toEqual([
      ["FL1x1", undefined],
      ["F2", { holds: true, reason: "real", model: "m", round: 2 }],
    ]);
    const targets = replyTargets(rows);
    expect([...targets.files.keys()]).toEqual(["FL1x1", "F2"]);
    expect([...targets.held]).toEqual(["F2"]);
  });
});
