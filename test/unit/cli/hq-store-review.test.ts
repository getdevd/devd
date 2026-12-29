import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { FindingReplyKind, NewReviewVerdict } from "../../../src/core/store.ts";
import { HQ_OWNED, Store } from "../../../src/core/store.ts";
import type { ReviewLedger } from "../../../src/gates/review/gate.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * The ledger and the fake HQ are loaded inside each test and checked by assertion, so a
 * base without them fails each test by assertion instead of failing to load the file.
 */
async function newWorld() {
  const w = await import("../../helpers/hq-world.ts").catch(() => null);
  const ledgerMod = await import("../../../src/cli/hq-review-ledger.ts").catch(() => null);
  expect(w).not.toBeNull();
  expect(ledgerMod?.hqReviewLedger).toBeDefined();
  if (w === null || ledgerMod === null) throw new Error("the HQ helpers are missing");
  const hq = new w.HqWorld(new FakeClock(1_000));
  const ledger: ReviewLedger = ledgerMod.hqReviewLedger(w.workerCall(hq), hq.clock);
  return { w, hq, ledger };
}

const verdict = (over: Partial<NewReviewVerdict> = {}): NewReviewVerdict => ({
  card_id: "MOX-1",
  base_commit: "b1",
  head_tree: "t1",
  round: 1,
  verdict: "FAIL",
  findings: "[]",
  ...over,
});

const Thrown = z.looseObject({ name: z.string(), kind: z.string(), message: z.string() });

/** The name, kind and message of an HqLedgerError, read by shape so the file loads on any base. */
const thrown = (failure: unknown) => Thrown.parse(failure);

/** What a ledger call throws, or null when it returns. */
async function failureOf(call: () => unknown): Promise<unknown> {
  try {
    await call();
    return null;
  } catch (e) {
    return e;
  }
}

const opCalls = (hq: { calls: readonly { argv: readonly string[] }[] }, op: string) =>
  hq.calls.filter((c) => c.argv.includes("hq-store") && c.argv.includes(op));

describe("the review ops on HQ", () => {
  test("the four reads are idempotent and the four writes are not", async () => {
    const mod = await import("../../../src/cli/hq-ops.ts");
    const flags = (names: string[]) => names.map((n) => mod.HQ_OPS[n]?.idempotent);
    expect(
      flags([
        "reviewBudget",
        "hasVerdictAtOtherBase",
        "latestReviewVerdictForCard",
        "reviewVerdictsForCard",
        "reviewPassed",
      ]),
    ).toEqual([true, true, true, true, true]);
    expect(
      flags(["recordNoVerdictAttempt", "recordReviewVerdict", "markRebased", "carryReview"]),
    ).toEqual([false, false, false, false]);
  });

  test("the reads answer from HQ's rows", async () => {
    const { hq, ledger } = await newWorld();
    hq.store((s) => {
      s.recordReviewVerdict(verdict({ verdict: "PASS" }));
      s.recordReviewVerdict(verdict({ round: 2, base_commit: "b2", head_tree: "t2" }));
      s.addReviewCap("MOX-1", "fix");
    });
    expect(await ledger.reviewBudget("MOX-1")).toMatchObject({ rounds_used: 2, cap_extra: 3 });
    expect(await ledger.hasVerdictAtOtherBase("MOX-1", "b1")).toBe(true);
    expect(await ledger.hasVerdictAtOtherBase("MOX-1", "zz")).toBe(true);
    expect(await ledger.hasVerdictAtOtherBase("MOX-2", "b1")).toBe(false);
    expect(await ledger.reviewPassed("MOX-1", "b1", "t1")).toBe(true);
    expect(await ledger.reviewPassed("MOX-1", "b2", "t2")).toBe(false);
    expect(await ledger.latestReviewVerdictForCard("MOX-1")).toMatchObject({ head_tree: "t2" });
    expect(await ledger.latestReviewVerdictForCard("MOX-9")).toBeNull();
    const rows = await ledger.reviewVerdictsForCard("MOX-1");
    expect(rows.map((r) => r.head_tree)).toEqual(["t1", "t2"]);
    expect(await ledger.reviewVerdictsForCard("MOX-9")).toEqual([]);
  });

  test("reviewVerdictsForCard rejects extra input keys", async () => {
    const mod = await import("../../../src/cli/hq-ops.ts");
    const op = mod.HQ_OPS.reviewVerdictsForCard;
    expect(op).toBeDefined();
    expect(op?.input.safeParse({ card: "MOX-1" }).success).toBe(true);
    expect(op?.input.safeParse({ card: "MOX-1", extra: 1 }).success).toBe(false);
  });

  test("the writes change HQ's rows and nothing else", async () => {
    const { hq, ledger } = await newWorld();
    await ledger.recordNoVerdictAttempt("MOX-1");
    await ledger.recordNoVerdictAttempt("MOX-1");
    await ledger.recordReviewVerdict(verdict({ verdict: "PASS", rebase_review: true }));
    await ledger.markRebased("MOX-1");
    expect(
      await ledger.carryReview("MOX-1", { base: "b1", tree: "t1" }, { base: "b2", tree: "t2" }),
    ).toBe(true);
    expect(
      await ledger.carryReview("MOX-1", { base: "no", tree: "no" }, { base: "b2", tree: "t3" }),
    ).toBe(false);
    const budget = hq.store((s) => s.reviewBudget("MOX-1"));
    expect(budget.no_verdict_attempts).toBe(2);
    expect(budget.rebased_at).toBe(1_000);
    expect(budget.rebase_rounds_used).toBe(1);
    const carried = hq.store((s) => s.latestReviewVerdict("MOX-1", "b2", "t2"));
    expect(carried).toMatchObject({ verdict: "PASS", carried_from_tree: "t1" });
  });

  test("a write is sent once and lands on HQ", async () => {
    const { hq, ledger } = await newWorld();
    await ledger.recordReviewVerdict(verdict());
    await ledger.recordNoVerdictAttempt("MOX-1");
    expect(opCalls(hq, "recordReviewVerdict")).toHaveLength(1);
    expect(opCalls(hq, "recordNoVerdictAttempt")).toHaveLength(1);
    expect(hq.store((s) => s.reviewBudget("MOX-1"))).toMatchObject({
      rounds_used: 1,
      no_verdict_attempts: 1,
    });
  });

  test("a bad row is rejected by the client before any call", async () => {
    const { hq, ledger } = await newWorld();
    const failure = await failureOf(() => ledger.recordReviewVerdict(verdict({ round: 0 })));
    expect(thrown(failure).name).toBe("HqLedgerError");
    expect(thrown(failure).kind).toBe("rejected");
    expect(hq.calls).toHaveLength(0);
  });
});

/** A store that guards one table only, so a throw can only come from that table's guard. */
function storeGuarding(table: string): Store {
  const opened = Store.open(join(tempDir(), `${table}.db`), new FakeClock(5), { hqOwned: [table] });
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

describe("a worker store may not write the review tables", () => {
  test("HQ_OWNED names both review tables", () => {
    expect(HQ_OWNED).toContain("review_verdicts");
    expect(HQ_OWNED).toContain("review_budgets");
  });

  test("a guarded review_verdicts aborts the verdict write and leaves no row", () => {
    const s = storeGuarding("review_verdicts");
    expect(() => s.recordReviewVerdict(verdict())).toThrow("table review_verdicts is owned by HQ");
    expect(s.latestReviewVerdictForCard("MOX-1")).toBeNull();
    s.close();
  });

  test("a guarded review_budgets aborts every budget write and leaves the budget alone", () => {
    const writes: Array<(s: Store) => unknown> = [
      (s) => s.recordNoVerdictAttempt("MOX-1"),
      (s) => s.addReviewCap("MOX-1", "fix"),
      (s) => s.raiseReviewCap("MOX-1"),
      (s) => s.markRebased("MOX-1"),
    ];
    for (const write of writes) {
      const s = storeGuarding("review_budgets");
      expect(() => write(s)).toThrow("table review_budgets is owned by HQ");
      expect(s.reviewBudget("MOX-1")).toMatchObject({
        rounds_used: 0,
        no_verdict_attempts: 0,
        cap_extra: 0,
        rebased_at: null,
      });
      s.close();
    }
  });

  test("a store with no guard writes them: HQ itself is not blocked", () => {
    const opened = Store.open(join(tempDir(), "hq.db"), new FakeClock(5));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.recordReviewVerdict(verdict());
    opened.value.markRebased("MOX-1");
    expect(opened.value.reviewBudget("MOX-1").rounds_used).toBe(1);
    opened.value.close();
  });
});

describe("failures of the path to HQ", () => {
  test("a read with HQ unreachable is retried, then throws HQ down, retry", async () => {
    const { hq, ledger } = await newWorld();
    hq.failIf = () => ({ kind: "unreachable", detail: "no route" });
    const failure = await failureOf(() => ledger.reviewBudget("MOX-1"));
    expect(thrown(failure).name).toBe("HqLedgerError");
    expect(thrown(failure).kind).toBe("unreachable");
    expect(thrown(failure).message).toBe("HQ down, retry");
    expect(hq.calls).toHaveLength(4);
  });

  test("a write with a lost reply is sent once, HQ holds one row, the error is may-have-run", async () => {
    const { hq, ledger } = await newWorld();
    hq.loseReplyIf = () => ({ kind: "unreachable", detail: "connection lost" });
    const failure = await failureOf(() => ledger.recordReviewVerdict(verdict()));
    expect(thrown(failure).name).toBe("HqLedgerError");
    expect(thrown(failure).kind).toBe("may-have-run");
    expect(thrown(failure).message).toContain("may have run");
    expect(opCalls(hq, "recordReviewVerdict")).toHaveLength(1);
    expect(hq.store((s) => s.reviewBudget("MOX-1").rounds_used)).toBe(1);
  });

  test("a read that fails for another reason than the route throws rejected with that message", async () => {
    const { hq, ledger } = await newWorld();
    hq.failIf = () => ({ kind: "key-rejected", detail: "the key was refused" });
    const failure = await failureOf(() => ledger.reviewPassed("MOX-1", "b", "t"));
    expect(thrown(failure).kind).toBe("rejected");
    expect(thrown(failure).message).toContain("the key was refused");
  });
});

describe("the waiver ops", () => {
  test("waiveFinding is not idempotent, the list is, and both reject extra input keys", async () => {
    const { HQ_OPS } = await import("../../../src/cli/hq-ops.ts");
    expect(HQ_OPS.waiveFinding?.idempotent).toBe(false);
    expect(HQ_OPS.findingWaiversForCard?.idempotent).toBe(true);
    const good = { card: "A-1", finding: "F1", reason: "r", caller_role: null, session_id: null };
    expect(HQ_OPS.waiveFinding?.input.safeParse(good).success).toBe(true);
    expect(HQ_OPS.waiveFinding?.input.safeParse({ ...good, extra: 1 }).success).toBe(false);
    expect(HQ_OPS.findingWaiversForCard?.input.safeParse({ card: "A-1", extra: 1 }).success).toBe(
      false,
    );
  });
});

describe("waivers_seen through the HQ op", () => {
  const finding = { id: "F1", severity: "blocker", file: "a.ts", line: 1, problem: "p", fix: "f" };
  async function worldWithWaiver() {
    const world = await newWorld();
    world.hq.store((s) => {
      s.recordReviewVerdict(verdict({ findings: JSON.stringify([finding]) }));
      s.waiveFinding({
        card: "MOX-1",
        finding: "F1",
        reason: "ruled on",
        caller_role: "tl",
        session_id: null,
      });
    });
    return world;
  }

  test("the op rejects extra keys in the row and takes waivers_seen", async () => {
    const { HQ_OPS } = await import("../../../src/cli/hq-ops.ts");
    const op = HQ_OPS.recordReviewVerdict;
    expect(op?.input.safeParse({ row: { ...verdict(), waivers_seen: 1 } }).success).toBe(true);
    expect(op?.input.safeParse({ row: { ...verdict(), extra: 1 } }).success).toBe(false);
  });

  test("a count that differs is refused on HQ with `waivers changed`; the others are recorded", async () => {
    const { hq, ledger } = await worldWithWaiver();
    const refused = await failureOf(() =>
      ledger.recordReviewVerdict(verdict({ round: 2, waivers_seen: 0 })),
    );
    expect(thrown(refused).kind).toBe("rejected");
    expect(thrown(refused).message).toContain("waivers changed");
    expect(hq.store((s) => s.reviewBudget("MOX-1").rounds_used)).toBe(1);
    await ledger.recordReviewVerdict(verdict({ round: 2, waivers_seen: 1 }));
    await ledger.recordReviewVerdict(verdict({ round: 3 }));
    expect(hq.store((s) => s.reviewBudget("MOX-1").rounds_used)).toBe(3);
  });
});

describe("the finding reply ops", () => {
  const FIXED: FindingReplyKind = "fixed";
  test("the ops reject extra input keys, and only the write is not idempotent", async () => {
    const { HQ_OPS } = await import("../../../src/cli/hq-ops.ts");
    const reply = {
      card: "MOX-1",
      finding: "F1",
      kind: "disputed",
      ref: null,
      reason: "why",
      expected_row: 0,
    };
    expect(HQ_OPS.recordFindingReply?.input.safeParse(reply).success).toBe(true);
    expect(HQ_OPS.recordFindingReply?.input.safeParse({ ...reply, extra: 1 }).success).toBe(false);
    expect(HQ_OPS.findingRepliesForCard?.input.safeParse({ card: "MOX-1", extra: 1 }).success).toBe(
      false,
    );
    expect(HQ_OPS.recordFindingReply?.idempotent).toBe(false);
    expect(HQ_OPS.findingRepliesForCard?.idempotent).toBe(true);
  });

  test("a worker writes and reads replies on HQ; a refusal comes back as refused", async () => {
    const { hq, ledger } = await newWorld();
    const findings = JSON.stringify([
      {
        id: "F1",
        severity: "major",
        file: "a.ts",
        line: 1,
        problem: "p",
        fix: "f",
        disposition: "blocking",
      },
    ]);
    hq.store((s) => s.recordReviewVerdict(verdict({ findings })));
    const reply = {
      card: "MOX-1",
      finding: "F1",
      kind: FIXED,
      ref: "abc1234",
      reason: null,
    };
    const stale = await ledger.recordFindingReply({ ...reply, expected_row: 0 });
    expect(stale).toMatchObject({ kind: "refused" });
    expect(await ledger.recordFindingReply({ ...reply, expected_row: 1 })).toEqual({
      kind: "recorded",
      after_row: 1,
    });
    const rows = await ledger.findingRepliesForCard("MOX-1");
    expect(rows.map((r) => [r.finding_id, r.kind, r.ref, r.after_row])).toEqual([
      ["F1", "fixed", "abc1234", 1],
    ]);
  });
});
