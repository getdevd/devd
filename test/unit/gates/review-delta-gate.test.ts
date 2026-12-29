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

const sha = (c: string) => c.repeat(40);
const PASS = { verdict: "PASS", findings: [] };

function setup() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(":memory:", clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  let base = sha("a");
  let tree = sha("1");
  let unreadable = false;
  const reviewer = new FakeReviewer(() => ok({ message: "", usage: null, structured: PASS }));
  reviewer.autoStructure = false;
  const at = (b: string, t: string) => {
    base = b;
    tree = t;
    store.putVerification(
      {
        card_id: CardId.parse("A-1"),
        base_commit: b,
        tree_id: t,
        passed: true,
        verified_at: 1,
        result: VerifyResult.parse({
          card_id: "A-1",
          base_commit: b,
          head_commit: b,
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
        }),
      },
      "static",
    );
  };
  at(base, tree);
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
        readChange: async (_repo, _branch, _deps, deltaBaseFor) => {
          const deltaBase = deltaBaseFor?.(base) ?? null;
          const full = {
            baseCommit: base,
            headCommit: base,
            headTree: tree,
            diff: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
            files: [],
            omitted: [],
          };
          if (deltaBase === null) return ok(full);
          if (unreadable) return ok({ ...full, deltaFallback: "the old tree is gone" });
          const lines = new Map<string, Set<number>>();
          return ok({
            ...full,
            diff: "",
            delta: { base: deltaBase, diff: "", paths: [], lines },
          });
        },
      },
    );
  const calls = () =>
    store.eventsOfKind("review.call").map((e) => JSON.parse(JSON.stringify(e.data)));
  return {
    store,
    reviewer,
    run,
    at,
    calls,
    unreadable: () => {
      unreadable = true;
    },
  };
}

describe("rounds of a card at one base commit", () => {
  test("round 1 is full, round 2 is a delta review against round 1's tree", async () => {
    const t = setup();
    await t.run();
    t.at(sha("a"), sha("2"));
    await t.run();
    const [first, second] = t.calls();
    expect(first).toMatchObject({ delta: false, delta_base: null });
    expect(second).toMatchObject({ delta: true, delta_base: sha("1"), paths: [] });
  });

  test("the round after a rebase is full; the next one is a delta against it", async () => {
    const t = setup();
    await t.run();
    t.at(sha("b"), sha("2"));
    await t.run();
    t.at(sha("b"), sha("3"));
    await t.run();
    const calls = t.calls();
    expect(calls.map((c) => c.delta)).toEqual([false, false, true]);
    expect(calls[2]?.delta_base).toBe(sha("2"));
  });

  test("a delta base that cannot be read gives a full review and an event", async () => {
    const t = setup();
    await t.run();
    t.at(sha("a"), sha("2"));
    t.unreadable();
    await t.run();
    expect(t.calls()[1]?.delta).toBe(false);
    expect(t.store.eventsOfKind("review.delta-fallback").length).toBe(1);
  });
});
