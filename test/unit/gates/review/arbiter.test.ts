/**
 * The dispute arbiter of `runReview`: when it is asked, what it is shown, and what its answer
 * does to the stored row. A fake reviewer and a fake arbiter; the rows are seeded in an
 * in-memory store.
 */
import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../../src/core/clock.ts";
import { CardId } from "../../../../src/core/ids.ts";
import { MemoryLogger } from "../../../../src/core/log.ts";
import { err, ok, type Result } from "../../../../src/core/result.ts";
import { Store, WaiversChangedError } from "../../../../src/core/store.ts";
import { arbiterFor } from "../../../../src/gates/review/arbiter.ts";
import { type ReviewLedger, runReview } from "../../../../src/gates/review/gate.ts";
import type { ReviewerError, ReviewerReply } from "../../../../src/gates/review/reviewer.ts";
import { VerifyResult } from "../../../../src/verify/verify.ts";
import { FakeReviewer } from "../../../helpers/fake-reviewer.ts";
import { tempDir } from "../../../helpers/tmp.ts";

const CARD = "A-1";
const BASE = "a".repeat(40);
const FILE = "src/a.ts";
const OTHER = "src/other.ts";
const DIFF = [
  `diff --git a/${FILE} b/${FILE}`,
  "@@ -1 +1 @@",
  "-old line of a",
  "+cited hunk line",
  `diff --git a/${OTHER} b/${OTHER}`,
  "@@ -1 +1 @@",
  "-old line of other",
  "+uncited hunk line",
  "",
].join("\n");
const FILES = [
  { path: FILE, text: "export const cited = 1;\n" },
  { path: OTHER, text: "export const uncitedText = 2;\n" },
];

const finding = (over: object = {}) => ({
  severity: "major",
  file: FILE,
  line: 1,
  problem: "add ignores its second argument",
  fix: "sum both",
  criterion_ref: "C1",
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
  ...over,
});
const stored = (id: string, over: object = {}) => ({
  ...finding(),
  id,
  disposition: "blocking",
  ...over,
});
const REASK = finding({ prior_ref: "F1", evidence: "add(1, 2) returns 1" });

/** The tree id of review `n`. */
const treeOf = (n: number) => String(n).padStart(40, "0");
/** The `holds` of a stored finding's arbiter mark, or undefined. */
const holdsOf = (f: Record<string, unknown>) => {
  const mark = f.arbiter;
  return typeof mark === "object" && mark !== null && "holds" in mark ? mark.holds : undefined;
};

type Reply = Result<ReviewerReply, ReviewerError>;
const answer = (structured: object): Reply => ok({ message: "", usage: null, structured });
const said = (json: object): Reply => ok({ message: JSON.stringify(json), usage: null });

function world() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(":memory:", clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  let base = BASE;
  let tree = treeOf(0);
  let reviewed: Reply = answer({ verdict: "FAIL", findings: [REASK] });
  const reviewer = new FakeReviewer(() => reviewed);
  reviewer.autoStructure = false;
  const arbiterFake = new FakeReviewer(() => said({ holds: false, reason: "the code sums both" }));
  const verify = () => {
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
      duration_ms: 1,
      verified_at: 1,
    });
    store.putVerification(
      {
        card_id: CardId.parse(CARD),
        base_commit: base,
        tree_id: tree,
        passed: true,
        verified_at: 1,
        result,
      },
      "static",
    );
  };
  const latestRow = () => store.reviewVerdictsForCard(CARD).at(-1)?.id ?? 0;
  const t = {
    store,
    clock,
    reviewer,
    arbiterFake,
    /** Adds a FAIL row with these findings. */
    row: (findings: object[]) => {
      const n = store.reviewVerdictsForCard(CARD).length + 1;
      store.recordReviewVerdict({
        card_id: CARD,
        base_commit: base,
        head_tree: `seed${n}`,
        round: n,
        verdict: "FAIL",
        findings: JSON.stringify(findings),
      });
    },
    reply: (kind: "fixed" | "disputed", finding = "F1") => {
      clock.advance(10);
      return store.recordFindingReply({
        card: CARD,
        finding,
        kind,
        ref: kind === "fixed" ? "c".repeat(40) : null,
        reason: kind === "disputed" ? "the second argument is summed on line 1" : null,
        expected_row: latestRow(),
      });
    },
    review: (structured: object) => {
      reviewed = answer(structured);
    },
    rebase: () => {
      base = "e".repeat(40);
    },
    /** Runs one review of a new tree with the arbiter of a `codex` review. */
    run: (opts: { arbiter?: boolean; ledger?: ReviewLedger } = {}) => {
      clock.advance(10);
      tree = treeOf(store.reviewVerdictsForCard(CARD).length + 1);
      verify();
      const logger = new MemoryLogger(clock);
      const arbiter =
        opts.arbiter === false
          ? {}
          : { arbiter: arbiterFor(arbiterFake.factory(), "codex", { clock, logger }) };
      return runReview(
        { card: CARD, repo: "/none", baseBranch: undefined },
        {
          store,
          ...(opts.ledger === undefined ? {} : { ledger: opts.ledger }),
          clock,
          logger,
          reviewer,
          ...arbiter,
          verifyResults: { find: () => null },
          lockDir: tempDir(),
          readCard: async () =>
            ok({
              id: CARD,
              title: "t",
              description: "x\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: add sums\n",
            }),
          readChange: async () =>
            ok({
              baseCommit: base,
              headCommit: base,
              headTree: tree,
              diff: DIFF,
              files: FILES,
              omitted: [],
            }),
        },
      );
    },
    /** The findings of the latest row. */
    findings: (): Record<string, unknown>[] =>
      JSON.parse(store.reviewVerdictsForCard(CARD).at(-1)?.findings ?? "[]"),
    verdict: () => store.reviewVerdictsForCard(CARD).at(-1)?.verdict,
    events: () => store.eventsOfKind("review.arbiter").map((e) => e.data),
  };
  return t;
}

/** F1 raised in review 1, answered `fixed`, raised again in review 2, answered `disputed`. */
function answeredTwice() {
  const t = world();
  t.row([stored("F1")]);
  expect(t.reply("fixed").kind).toBe("recorded");
  t.row([stored("F1", { prior_ref: "F1" })]);
  expect(t.reply("disputed").kind).toBe("recorded");
  return t;
}

describe("when the arbiter is asked", () => {
  test("a re-raise after answers in two rounds asks it once, on the other tool", async () => {
    const t = answeredTwice();
    const res = await t.run();
    expect(res.ok && res.value.kind).toBe("verdict");
    expect(t.arbiterFake.prompts).toHaveLength(1);
    expect(t.arbiterFake.toolsGiven).toEqual(["claude"]);
    expect(t.arbiterFake.modelsGiven).toEqual(["claude-opus-5-5"]);
  });

  test("a claude review gets the codex arbiter", () => {
    const fake = new FakeReviewer(() => said({}));
    const clock = new FakeClock(1);
    const built = arbiterFor(fake.factory(), "claude", { clock, logger: new MemoryLogger(clock) });
    expect(fake.toolsGiven).toEqual([]);
    expect(built.reviewer()).toBe(built.reviewer());
    expect(built.tool).toBe("codex");
    expect(fake.toolsGiven).toEqual(["codex"]);
    expect(fake.modelsGiven).toEqual(["gpt-6.1-sol"]);
  });

  test("two answers after the same row do not ask it", async () => {
    const t = world();
    t.row([stored("F1")]);
    t.reply("fixed");
    t.reply("disputed");
    t.row([stored("F1", { prior_ref: "F1" })]);
    await t.run();
    expect(t.arbiterFake.prompts).toHaveLength(0);
    expect(t.events()).toEqual([]);
  });

  test("one answer does not ask it", async () => {
    const t = world();
    t.row([stored("F1")]);
    t.reply("disputed");
    t.row([stored("F1", { prior_ref: "F1" })]);
    await t.run();
    expect(t.arbiterFake.prompts).toHaveLength(0);
  });

  test("a minor re-raise does not ask it", async () => {
    const t = answeredTwice();
    t.review({ findings: [{ ...REASK, severity: "minor" }] });
    await t.run();
    expect(t.arbiterFake.prompts).toHaveLength(0);
  });

  test("a re-raise that settle does not leave blocking does not ask it", async () => {
    const t = answeredTwice();
    t.store.waiveFinding({
      card: CARD,
      finding: "F1",
      reason: "accepted by the owner",
      caller_role: null,
      session_id: null,
    });
    await t.run();
    expect(t.findings().map((f) => f.disposition)).toEqual(["waived"]);
    expect(t.arbiterFake.prompts).toHaveLength(0);
  });

  test("a prior that already carries an answer does not ask it", async () => {
    const t = world();
    const mark = { holds: true, reason: "real", model: "m", round: 2 };
    t.row([stored("F1")]);
    t.reply("fixed");
    t.row([stored("F1", { prior_ref: "F1", arbiter: mark })]);
    t.reply("fixed");
    await t.run();
    expect(t.arbiterFake.prompts).toHaveLength(0);
    expect(t.findings().map((f) => [f.disposition, f.arbiter])).toEqual([["blocking", mark]]);
  });

  test("two findings that repeat the same id ask it once and both take the answer", async () => {
    const t = answeredTwice();
    t.review({ findings: [REASK, { ...REASK, line: 2 }] });
    await t.run();
    expect(t.arbiterFake.prompts).toHaveLength(1);
    expect(t.findings().map((f) => [f.disposition, holdsOf(f)])).toEqual([
      ["decided", false],
      ["decided", false],
    ]);
  });
});

describe("what the arbiter is shown", () => {
  test("the finding, each reply, and the diff and text of the cited file only", async () => {
    const t = answeredTwice();
    await t.run();
    const prompt = t.arbiterFake.prompts[0] ?? "";
    expect(prompt).toContain("add ignores its second argument");
    expect(prompt).toContain("add(1, 2) returns 1");
    expect(prompt).toContain('"kind": "fixed"');
    expect(prompt).toContain(`"commit": "${"c".repeat(40)}"`);
    expect(prompt).toContain('"kind": "disputed"');
    expect(prompt).toContain("the second argument is summed on line 1");
    expect(prompt).toContain("+cited hunk line");
    expect(prompt).toContain("export const cited = 1;");
    expect(prompt).not.toContain("uncited hunk line");
    expect(prompt).not.toContain("uncitedText");
  });
});

describe("what the answer does", () => {
  test("holds false closes the id; a later re-raise stays decided and does not ask again", async () => {
    const t = answeredTwice();
    await t.run();
    expect(t.verdict()).toBe("PASS");
    const [f] = t.findings();
    expect(f?.disposition).toBe("decided");
    expect(f?.decided_ref).toBeNull();
    expect(f?.arbiter).toEqual({
      holds: false,
      reason: "the code sums both",
      model: "claude-opus-5-5",
      round: 3,
    });
    expect(t.events()).toEqual([
      {
        card: CARD,
        review: 3,
        budget_round: 3,
        base_commit: BASE,
        head_tree: treeOf(3),
        finding: "F1",
        tool: "claude",
        model: "claude-opus-5-5",
        outcome: "closed",
        reason: "the code sums both",
        duration_ms: 0,
      },
    ]);
    t.review({ findings: [{ ...REASK, evidence: "add(2, 2) returns 2" }] });
    await t.run();
    expect(t.verdict()).toBe("PASS");
    expect(t.findings().map((x) => x.disposition)).toEqual(["decided"]);
    expect(t.arbiterFake.prompts).toHaveLength(1);
    const refused = t.reply("disputed");
    expect(refused.kind).toBe("refused");
    expect(refused.kind === "refused" && refused.why).toContain("has no blocking finding F1");
  });

  test("holds true keeps the id blocking with the mark; a disputed reply is refused, fixed is not", async () => {
    const t = answeredTwice();
    t.arbiterFake.respond = () => said({ holds: true, reason: "line 1 drops b" });
    await t.run();
    expect(t.verdict()).toBe("FAIL");
    expect(t.findings().map((f) => [f.disposition, holdsOf(f)])).toEqual([["blocking", true]]);
    expect(t.events().map((e) => e.outcome)).toEqual(["held"]);
    const before = t.store.findingRepliesForCard(CARD).length;
    expect(t.reply("disputed")).toEqual({
      kind: "refused",
      why: `the arbiter held finding F1 of ${CARD}; fix it`,
    });
    expect(t.store.findingRepliesForCard(CARD)).toHaveLength(before);
    expect(t.reply("fixed").kind).toBe("recorded");
  });

  const failures: [string, () => Reply, string][] = [
    [
      "exits non-zero",
      () => err({ kind: "process-failed", detail: "exit code 1", usage: null }),
      "process-failed: exit code 1",
    ],
    [
      "times out",
      () => err({ kind: "timed-out", detail: "no answer in 900000 ms", usage: null }),
      "timed-out",
    ],
    ["answers outside the schema", () => said({ holds: "yes", reason: "" }), "invalid answer"],
  ];
  for (const [name, respond, detail] of failures) {
    test(`an arbiter that ${name} leaves the finding as settle left it, and is asked again`, async () => {
      const t = answeredTwice();
      t.arbiterFake.respond = respond;
      await t.run();
      expect(t.verdict()).toBe("FAIL");
      const [f] = t.findings();
      expect(f?.disposition).toBe("blocking");
      expect(f !== undefined && "arbiter" in f).toBe(false);
      const events = t.events();
      expect(events.map((e) => e.outcome)).toEqual(["failed"]);
      expect(events[0]?.reason).toContain(detail);
      await t.run();
      expect(t.arbiterFake.prompts).toHaveLength(2);
    });
  }

  test("no arbiter in the deps makes no call", async () => {
    const t = answeredTwice();
    await t.run({ arbiter: false });
    expect(t.arbiterFake.prompts).toHaveLength(0);
    expect(t.verdict()).toBe("FAIL");
  });

  test("a row settled again after a waiver race keeps the answer and asks once", async () => {
    const t = answeredTwice();
    let thrown = 0;
    const store = t.store;
    const ledger = new Proxy(store, {
      get(target, key) {
        if (key === "recordReviewVerdict") {
          return (row: Parameters<Store["recordReviewVerdict"]>[0]) => {
            if (thrown++ === 0) throw new WaiversChangedError();
            return target.recordReviewVerdict(row);
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await t.run({ ledger });
    expect(thrown).toBe(2);
    expect(t.arbiterFake.prompts).toHaveLength(1);
    expect(t.findings().map((f) => [f.disposition, holdsOf(f)])).toEqual([["decided", false]]);
    expect(t.verdict()).toBe("PASS");
  });
});

describe("scope freeze in the gate", () => {
  test("a new finding at review 3 of a rebase review (rebase round 1) is parked", async () => {
    const t = world();
    t.row([stored("F1")]);
    t.row([]);
    t.rebase();
    t.review({ findings: [finding({ evidence: "add(1, 2) returns 1" })] });
    const res = await t.run();
    expect(res.ok && res.value.kind === "verdict" && res.value.budget).toBe("rebase");
    expect(res.ok && res.value.kind === "verdict" && res.value.round).toBe(1);
    expect(t.findings().map((f) => f.disposition)).toEqual(["parked"]);
    expect(t.verdict()).toBe("PASS");
    const parked = t.store.eventsOfKind("review.finding-parked").map((e) => e.data);
    expect(parked).toEqual([{ card: CARD, round: 3, finding: "F2", rule: "scope-freeze" }]);
  });
});
