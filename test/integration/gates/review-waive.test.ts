/**
 * A review records its verdict against the waivers it settled with. The seam on the ledger
 * pauses a review after the model answered and `settle` ran, just before its first record
 * attempt, so a waiver commits at the one point where the order matters.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { hqReviewLedger } from "../../../src/cli/hq-review-ledger.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewReviewVerdict, Store, WaiversChangedError } from "../../../src/core/store.ts";
import { type ReviewLedger, runReview } from "../../../src/gates/review/gate.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { HqWorld, workerCall } from "../../helpers/hq-world.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Setup is a repo with a commit (about 6 git children). Each review reads the key (3) and the
// change (about 9); the worst test makes two reviews.
setDefaultTimeout(budget({ git: 40 }));

const own = () => lastingTempDir("devd-review-waive-", () => {});

const CARD = "A-1";
const DESCRIPTION = `Make add() add.

## Acceptance criteria
C1 | kind: pre-merge | assert: add sums

## Decided
D1 | scope: any | topic: odd inputs | reason: handled by the caller
`;

const EXTRA = {
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
};
const first = {
  severity: "major",
  file: "src/sum.ts",
  line: 1,
  problem: "add() is wrong",
  fix: "return a + b",
  ...EXTRA,
};
const again = { ...first, prior_ref: "F1" };
const decided = {
  ...first,
  line: 2,
  problem: "a decided point",
  criterion_ref: null,
  decided_ref: "D1",
};

const answer = (verdict: "PASS" | "FAIL", findings: object[]) =>
  ok({ message: JSON.stringify({ verdict, findings }), usage: null });

async function setup() {
  const repo = await GitRepo.create({ "src/sum.ts": "export const add = () => 0;\n" }, own());
  await repo.git(["checkout", "-q", "-b", "work"]);
  let n = 0;
  const change = async () => {
    n += 1;
    repo.write("src/sum.ts", `export const add = () => ${n};\n`);
    await repo.commitAll(`change ${n}`);
  };
  await change();
  const clock = new SupervisedClock(1_000);
  const store = (() => {
    const opened = Store.open(join(own(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    return opened.value;
  })();
  const world = new HqWorld(clock);
  const reviewer = new FakeReviewer(() => answer("FAIL", [first]));
  const lockDir = own();

  async function key() {
    const base = await repo.git(["merge-base", "main", "HEAD"]);
    return { base, tree: await repo.git(["rev-parse", "HEAD^{tree}"]) };
  }
  async function verify() {
    const { base, tree } = await key();
    const result = VerifyResult.parse({
      card_id: CARD,
      base_commit: base,
      head_commit: base,
      tree_id: tree,
      passed: true,
      error_code: null,
      detail: null,
      class: "fix_check",
      reason: null,
      fix_check: null,
      base_outcomes: null,
      head_outcomes: null,
      attempt: 1,
      duration_ms: 10,
      verified_at: 500,
    });
    store.putVerification(
      {
        card_id: CardId.parse(CARD),
        base_commit: base,
        tree_id: tree,
        passed: true,
        verified_at: 500,
        result,
      },
      "static",
    );
  }
  /** A review of HEAD against `ledger`, after a PASS verify of its key. */
  async function review(ledger: ReviewLedger) {
    await verify();
    return runReview(
      { card: CARD, repo: repo.dir, baseBranch: undefined },
      {
        store,
        ledger,
        clock,
        logger: new MemoryLogger(clock),
        reviewer,
        verifyResults: storedVerifyResults(store),
        lockDir,
        readCard: async () => ok({ id: CARD, title: "Make add() add", description: DESCRIPTION }),
      },
    );
  }
  const waiveF1 = (s: Store) =>
    s.waiveFinding({
      card: CARD,
      finding: "F1",
      reason: "ruled on",
      caller_role: "tl",
      session_id: null,
    });
  return { repo, clock, store, world, reviewer, change, key, review, waiveF1 };
}

/** The ledger, with `before` run ahead of every record attempt. */
function seamed(
  ledger: ReviewLedger,
  before: (attempt: number, row: NewReviewVerdict) => unknown,
): { ledger: ReviewLedger; attempts: NewReviewVerdict[] } {
  const attempts: NewReviewVerdict[] = [];
  const wrapped = new Proxy(ledger, {
    get(target, name) {
      if (name === "recordReviewVerdict") {
        return async (row: NewReviewVerdict) => {
          attempts.push(row);
          await before(attempts.length, row);
          return target.recordReviewVerdict(row);
        };
      }
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ledger: wrapped, attempts };
}

describe("a review and a waiver that commit together", () => {
  test("the waiver commits just before the first record: refused, settled again with F1 waived, one PASS", async () => {
    const t = await setup();
    const seed = await t.review(t.store);
    expect(seed.ok && seed.value.kind === "verdict" && seed.value.verdict.verdict).toBe("FAIL");
    await t.change();
    t.reviewer.respond = () => answer("FAIL", [again, decided]);
    const roundsBefore = t.store.reviewBudget(CARD).rounds_used;
    const calls = t.reviewer.prompts.length;
    const seam = seamed(t.store, (attempt) => {
      if (attempt === 1) expect(t.waiveF1(t.store).kind).toBe("waived");
    });
    const res = await t.review(seam.ledger);
    expect(res.ok && res.value.kind === "verdict" && res.value.verdict.verdict).toBe("PASS");
    expect(seam.attempts.map((a) => a.waivers_seen)).toEqual([0, 1]);
    expect(seam.attempts.map((a) => a.verdict)).toEqual(["FAIL", "PASS"]);
    const { base, tree } = await t.key();
    expect(t.store.reviewPassed(CARD, base, tree)).toBe(true);
    expect(t.store.reviewBudget(CARD).rounds_used).toBe(roundsBefore + 1);
    expect(t.reviewer.prompts.length).toBe(calls + 1);
    const latest = t.store.latestReviewVerdict(CARD, base, tree);
    expect(JSON.parse(latest?.findings ?? "[]")).toMatchObject([
      { id: "F1", disposition: "waived" },
      { id: "F2", disposition: "decided" },
    ]);
    expect(t.store.eventsOfKind("review.finding-decided")).toHaveLength(1);
  });

  test("without a waiver in between, the first record is accepted", async () => {
    const t = await setup();
    await t.review(t.store);
    await t.change();
    t.reviewer.respond = () => answer("FAIL", [again, decided]);
    const seam = seamed(t.store, () => undefined);
    const res = await t.review(seam.ledger);
    expect(res.ok && res.value.kind === "verdict" && res.value.verdict.verdict).toBe("FAIL");
    expect(seam.attempts).toHaveLength(1);
    expect(t.store.eventsOfKind("review.finding-decided")).toHaveLength(1);
  });

  test("three refusals in a row: three attempts, one model call, no event, no row, no round, an hq error", async () => {
    const t = await setup();
    await t.review(t.store);
    await t.change();
    t.reviewer.respond = () => answer("FAIL", [again, decided]);
    const rows = t.store.reviewVerdictsForCard(CARD).length;
    const rounds = t.store.reviewBudget(CARD).rounds_used;
    const events = t.store.listEvents().length;
    const calls = t.reviewer.prompts.length;
    const seam = seamed(t.store, () => {
      throw new WaiversChangedError();
    });
    const res = await t.review(seam.ledger);
    expect(!res.ok && res.error.kind).toBe("hq");
    expect(seam.attempts).toHaveLength(3);
    expect(t.reviewer.prompts.length).toBe(calls + 1);
    expect(t.store.reviewVerdictsForCard(CARD)).toHaveLength(rows);
    expect(t.store.reviewBudget(CARD).rounds_used).toBe(rounds);
    expect(t.store.listEvents().length).toBe(events);
    expect(t.store.eventsOfKind("review.finding-decided")).toHaveLength(0);
  });
});

describe("on a worker", () => {
  test("the waiver commits on HQ between the snapshot and the record: HQ refuses, the retry reads HQ again and records a PASS", async () => {
    const t = await setup();
    const hq = hqReviewLedger(workerCall(t.world), t.clock);
    const { base } = await t.key();
    t.world.store((s) =>
      s.recordReviewVerdict({
        card_id: CARD,
        base_commit: base,
        head_tree: "old-tree",
        round: 1,
        verdict: "FAIL",
        findings: JSON.stringify([{ ...first, id: "F1", disposition: "blocking" }]),
      }),
    );
    t.reviewer.respond = () => answer("FAIL", [again, decided]);
    const seam = seamed(hq, (attempt) => {
      if (attempt === 1) expect(t.world.store(t.waiveF1).kind).toBe("waived");
    });
    const res = await t.review(seam.ledger);
    expect(res.ok && res.value.kind === "verdict" && res.value.verdict.verdict).toBe("PASS");
    expect(seam.attempts.map((a) => a.waivers_seen)).toEqual([0, 1]);
    const { tree } = await t.key();
    t.world.store((s) => {
      expect(s.reviewPassed(CARD, base, tree)).toBe(true);
      expect(s.reviewBudget(CARD).rounds_used).toBe(2);
    });
    const ops = (op: string) =>
      t.world.calls.filter((c) => c.argv.includes("hq-store") && c.argv.includes(op));
    expect(ops("recordReviewVerdict")).toHaveLength(2);
    // One read for the snapshot and one after the refusal.
    expect(ops("findingWaiversForCard")).toHaveLength(2);
    expect(t.reviewer.prompts).toHaveLength(1);
  });
});
