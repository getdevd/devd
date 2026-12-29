/**
 * `devd review reply --disputed` on a finding the arbiter held: refused with exit 2 and no row,
 * on HQ's own store and from a worker over the fake HQ. A `fixed` reply is still recorded.
 * No git and no reviewer: the rows are seeded in the store.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { hqReviewLedger } from "../../../src/cli/hq-review-ledger.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type RecordFindingReplyInput, Store } from "../../../src/core/store.ts";
import { HQ_SSH, HqWorld, homeWith, run, SESSION_ENV, workerCall } from "../../helpers/hq-world.ts";

const CARD = "MOX-1";
const clock = new FakeClock(1_000);
const MARK = { holds: true, reason: "line 1 drops b", model: "claude-opus-5-5", round: 3 };
const finding = (id: string, arbiter?: object) => ({
  id,
  severity: "major",
  file: "a.ts",
  line: 1,
  problem: "p",
  fix: "f",
  disposition: "blocking",
  ...(arbiter === undefined ? {} : { arbiter }),
});
/** F1 held by the arbiter, F2 never judged; both blocking in the latest row. */
const seed = (s: Store) =>
  s.recordReviewVerdict({
    card_id: CARD,
    base_commit: "b".repeat(40),
    head_tree: "c".repeat(40),
    round: 3,
    verdict: "FAIL",
    findings: JSON.stringify([finding("F1", MARK), finding("F2")]),
  });
const disputed = (id: string) => [
  "review",
  "reply",
  "--card",
  CARD,
  "--finding",
  id,
  "--disputed",
  "the code is right",
];

function hqHome() {
  const home = homeWith({});
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  seed(opened.value);
  opened.value.close();
  return home;
}
const repliesAt = (home: string) => {
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  try {
    return opened.value.findingRepliesForCard(CARD);
  } finally {
    opened.value.close();
  }
};

describe("a disputed reply to a finding the arbiter held", () => {
  test("is refused on HQ with exit 2 and writes no reply", async () => {
    const home = hqHome();
    const res = await run(disputed("F1"), { home, clock, env: SESSION_ENV });
    expect(res.code).toBe(2);
    expect(res.err).toContain(`the arbiter held finding F1 of ${CARD}; fix it`);
    expect(repliesAt(home)).toEqual([]);
    const other = await run(disputed("F2"), { home, clock, env: SESSION_ENV });
    expect(other.code).toBe(0);
    expect(repliesAt(home).map((r) => r.finding_id)).toEqual(["F2"]);
  });

  test("is refused from a worker over HQ with exit 2; a fixed reply is still recorded", async () => {
    const w = new HqWorld(clock);
    w.store(seed);
    const home = homeWith({ hq: HQ_SSH });
    const res = await run(disputed("F1"), { home, clock, env: SESSION_ENV, transport: w });
    expect(res.code).toBe(2);
    expect(res.err).toContain(`the arbiter held finding F1 of ${CARD}; fix it`);
    w.store((s) => expect(s.findingRepliesForCard(CARD)).toEqual([]));
    const ledger = hqReviewLedger(workerCall(w), clock);
    const latest = w.store((s) => s.reviewVerdictsForCard(CARD).at(-1)?.id ?? 0);
    const fixed = (ref: string) =>
      ({
        card: CARD,
        finding: "F1",
        kind: "fixed",
        ref,
        reason: null,
        expected_row: latest,
      }) satisfies RecordFindingReplyInput;
    expect((await ledger.recordFindingReply(fixed("d".repeat(40)))).kind).toBe("recorded");
    w.store((s) => {
      expect(s.findingRepliesForCard(CARD).map((r) => r.kind)).toEqual(["fixed"]);
      expect(s.recordFindingReply(fixed("e".repeat(40))).kind).toBe("recorded");
    });
  });
});
