import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { runReview } from "../../../src/gates/review/gate.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const TREE = "b".repeat(40);
const finding = (file: string, problem: string) => ({
  severity: "major",
  file,
  line: 3,
  problem,
  fix: "change it",
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
});
// Two blockers, so a waiver of one leaves the card without a waived PASS row.
const FAIL = {
  verdict: "FAIL",
  findings: [finding("src/a.ts", "wrong"), finding("src/b.ts", "also wrong")],
};
const PASS = { verdict: "PASS", findings: [] };

/** The id the review gave the first finding of the card's last round. */
function findingId(store: Store): string | undefined {
  const raw = store.reviewVerdictsForCard("A-1").at(-1)?.findings ?? "[]";
  const list: unknown = JSON.parse(raw);
  const first = Array.isArray(list) ? list[0] : undefined;
  return typeof first?.id === "string" ? first.id : undefined;
}

function setup() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(":memory:", clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  let tree = TREE;
  let structured: object = FAIL;
  const verify = (t: string) => {
    const result = VerifyResult.parse({
      card_id: "A-1",
      base_commit: BASE,
      head_commit: BASE,
      tree_id: t,
      passed: true,
      error_code: null,
      detail: null,
      class: "fix_check",
      reason: null,
      fix_check: null,
      base_outcomes: null,
      head_outcomes: null,
      attempt: 1,
      duration_ms: 1,
      verified_at: 1,
    });
    store.putVerification(
      {
        card_id: CardId.parse("A-1"),
        base_commit: BASE,
        tree_id: t,
        passed: true,
        verified_at: 1,
        result,
      },
      "static",
    );
  };
  verify(TREE);
  const reviewer = new FakeReviewer(() => ok({ message: "", usage: null, structured }));
  reviewer.autoStructure = false;
  const run = () =>
    runReview(
      { card: "A-1", repo: "/none", baseBranch: undefined },
      {
        store,
        clock,
        logger: new MemoryLogger(clock),
        reviewer,
        verifyResults: { find: () => null },
        lockDir: tempDir(),
        readCard: async () =>
          ok({
            id: "A-1",
            title: "t",
            description: "x\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: works\n",
          }),
        readChange: async () =>
          ok({
            baseCommit: BASE,
            headCommit: BASE,
            headTree: tree,
            diff: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
            files: [],
            omitted: [],
          }),
      },
    );
  return {
    store,
    clock,
    reviewer,
    run,
    newTree: (t: string) => {
      tree = t;
      verify(t);
    },
    answer: (s: object) => {
      structured = s;
    },
  };
}

describe("a review call on an unchanged tree", () => {
  test("is refused after a FAIL, uses no round and does not call the reviewer", async () => {
    const t = setup();
    await t.run();
    expect(t.reviewer.optionsGiven.length).toBe(1);
    const used = t.store.reviewBudget("A-1").rounds_used;
    const rows = t.store.reviewVerdictsForCard("A-1").length;
    expect(used).toBe(1);
    t.clock.advance(10);
    const res = await t.run();
    expect(t.store.reviewBudget("A-1").rounds_used).toBe(used);
    expect(t.store.reviewVerdictsForCard("A-1").length).toBe(rows);
    expect(res.ok && res.value.kind === "refused" ? res.value.refusal : null).toEqual({
      kind: "same-tree",
      round: 1,
    });
    expect(t.reviewer.optionsGiven.length).toBe(1);
  });

  test("is allowed when a finding reply is newer than the FAIL row", async () => {
    const t = setup();
    await t.run();
    t.clock.advance(1_500);
    const id = findingId(t.store);
    expect(id).toBeDefined();
    const reply = t.store.recordFindingReply({
      card: "A-1",
      finding: id ?? "",
      kind: "disputed",
      ref: null,
      reason: "the code is right",
      expected_row: t.store.reviewVerdictsForCard("A-1").at(-1)?.id ?? 0,
    });
    expect(reply.kind).not.toBe("refused");
    const res = await t.run();
    expect(res.ok && res.value.kind).toBe("verdict");
    expect(t.reviewer.optionsGiven.length).toBe(2);
  });

  test("is allowed when a finding waiver is newer than the FAIL row", async () => {
    const t = setup();
    await t.run();
    t.clock.advance(1_500);
    const id = findingId(t.store);
    expect(id).toBeDefined();
    const waived = t.store.waiveFinding({
      card: "A-1",
      finding: id ?? "",
      reason: "accepted by the owner",
      caller_role: null,
      session_id: null,
    });
    expect(waived).toEqual({ kind: "waived", passed: null });
    expect(t.store.reviewVerdictsForCard("A-1").at(-1)?.verdict).toBe("FAIL");
    const res = await t.run();
    expect(res.ok && res.value.kind).toBe("verdict");
    expect(t.reviewer.optionsGiven.length).toBe(2);
  });

  const reply = (t: ReturnType<typeof setup>) =>
    t.store.recordFindingReply({
      card: "A-1",
      finding: findingId(t.store) ?? "",
      kind: "disputed",
      ref: null,
      reason: "the code is right",
      expected_row: t.store.reviewVerdictsForCard("A-1").at(-1)?.id ?? 0,
    });
  const waive = (t: ReturnType<typeof setup>) =>
    t.store.waiveFinding({
      card: "A-1",
      finding: findingId(t.store) ?? "",
      reason: "accepted by the owner",
      caller_role: null,
      session_id: null,
    });
  const refusedKind = (res: Awaited<ReturnType<ReturnType<typeof setup>["run"]>>) =>
    res.ok && res.value.kind === "refused" ? res.value.refusal.kind : null;

  test("is refused when a reply was recorded at the same time as the FAIL row", async () => {
    const t = setup();
    await t.run();
    expect(reply(t).kind).not.toBe("refused");
    const res = await t.run();
    expect(refusedKind(res)).toBe("same-tree");
    expect(t.reviewer.optionsGiven.length).toBe(1);
  });

  test("is refused when the reply and the waiver are older than the last FAIL row", async () => {
    const t = setup();
    await t.run();
    t.clock.advance(10);
    expect(reply(t).kind).not.toBe("refused");
    expect(waive(t)).toEqual({ kind: "waived", passed: null });
    t.clock.advance(10);
    const second = await t.run();
    expect(second.ok && second.value.kind).toBe("verdict");
    t.clock.advance(10);
    const third = await t.run();
    expect(refusedKind(third)).toBe("same-tree");
    expect(t.reviewer.optionsGiven.length).toBe(2);
  });

  test("is allowed for a first call, after a PASS and on a different tree", async () => {
    const first = setup();
    const r1 = await first.run();
    expect(r1.ok && r1.value.kind).toBe("verdict");

    const passed = setup();
    passed.answer(PASS);
    await passed.run();
    const r2 = await passed.run();
    expect(r2.ok && r2.value.kind).toBe("verdict");
    expect(passed.reviewer.optionsGiven.length).toBe(2);

    const moved = setup();
    await moved.run();
    moved.newTree("c".repeat(40));
    const r3 = await moved.run();
    expect(r3.ok && r3.value.kind).toBe("verdict");
    expect(moved.reviewer.optionsGiven.length).toBe(2);
  });

  test("the refusal text names the round and what can justify another call", async () => {
    const mod = await import("../../../src/cli/review.ts");
    const outcomeOutput = mod.outcomeOutput;
    expect(outcomeOutput).toBeDefined();
    const out = outcomeOutput(
      "A-1",
      { kind: "refused", refusal: { kind: "same-tree", round: 14 } },
      null,
    );
    expect(out.text).toContain("round 14");
    expect(out.text).toContain("finding reply");
    expect(out.text).toContain("finding waiver");
    expect(out.text).toContain("same-tree");
  });
});
