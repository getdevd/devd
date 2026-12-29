/** `devd eval review-trend`: review numbers per UTC day, read from a store. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { reviewTrend } from "../../../src/eval/review-trend.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 24 * 60 * 60 * 1000;
const D1 = DAY;
const D2 = 2 * DAY;
const D3 = 3 * DAY;

const f = (id: string, over: object = {}) => ({
  id,
  severity: "major",
  file: "a.ts",
  line: 1,
  disposition: "blocking",
  ...over,
});

function seeded(): string {
  const path = join(tempDir("devd-review-trend-"), "devd.db");
  const opened = Store.open(path, new FakeClock(0));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.close();
  const db = new Database(path);
  const event = (at: number, kind: string, data: object) =>
    db
      .query("INSERT INTO events (at, kind, data) VALUES (?, ?, ?)")
      .run(at, kind, JSON.stringify(data));
  event(D1 + 5, "review.call", { card: "Z", outcome: "PASS" });
  event(D2 + 5, "review.call", { card: "A", outcome: "FAIL" });
  event(D3 + 1, "review.call", { card: "A", outcome: "FAIL" });
  event(D3 + 2, "review.call", { card: "A", outcome: "PASS" });
  event(D3 + 3, "review.call", { card: "B", outcome: "FAIL" });
  event(D3 + 4, "review.call", { card: "C", outcome: "no-verdict" });
  event(D3 + 5, "review.refused", { card: "A", reason: "cap-reached" });
  event(D3 + 6, "review.refused", { card: "A", reason: "cap-reached" });
  event(D3 + 7, "review.refused", { card: "B", reason: "rebase-cap-reached" });
  event(D3 + 8, "review.refused", { card: "C", reason: "no-verdict-limit" });
  const row = (card: string, at: number, findings: object[], carried: string | null = null) =>
    db
      .query(
        `INSERT INTO review_verdicts (card_id, base_commit, head_tree, round, verdict, findings, at,
          rebase_review, carried_from_tree) VALUES (?, 'b', 't', 1, 'FAIL', ?, ?, 0, ?)`,
      )
      .run(card, JSON.stringify(findings), at, carried);
  row("A", D2 + 1, [f("F1")]);
  row("A", D2 + 2, [f("F1"), f("F2")]);
  row("A", D3 + 1, [f("F9")], "t0");
  row("A", D3 + 2, [
    f("F1"),
    f("F3"),
    f("F4", { severity: "minor" }),
    f("F5", { disposition: "parked" }),
  ]);
  row("B", D3 + 3, [f("F1")]);
  const land = (card: string, at: number) =>
    db
      .query("INSERT INTO ship_landings (card_id, commit_sha, at) VALUES (?, ?, ?)")
      .run(card, "c".repeat(40), at);
  land("A", D3 + 10);
  land("B", D3 + 11);
  const reply = (kind: string, at: number) =>
    db
      .query(
        "INSERT INTO finding_replies (card_id, finding_id, kind, ref, reason, after_row, at) VALUES ('A', 'F1', ?, ?, ?, 1, ?)",
      )
      .run(kind, kind === "disputed" ? null : "x", kind === "disputed" ? "no" : null, at);
  reply("fixed", D3 + 1);
  reply("disputed", D3 + 2);
  reply("disputed", D3 + 3);
  reply("decided-by", D3 + 4);
  db.close();
  return path;
}

test("each UTC day: calls, cards, rounds of landed cards, cap blocks, late new findings, disputes", () => {
  const trend = reviewTrend(seeded(), D3 + DAY / 2, 2);
  if (!trend.ok) throw new Error(trend.error);
  expect(trend.value).toEqual([
    {
      day: "1970-01-03",
      review_calls: 1,
      cards_reviewed: 1,
      landed_cards: 0,
      mean_round: null,
      max_round: null,
      cap_blocks: 0,
      cap_block_cards: 0,
      late_new_findings: 0,
      replies: 0,
      disputed: 0,
      dispute_rate: null,
    },
    {
      day: "1970-01-04",
      review_calls: 3,
      cards_reviewed: 2,
      landed_cards: 2,
      mean_round: 2,
      max_round: 3,
      cap_blocks: 3,
      cap_block_cards: 2,
      late_new_findings: 1,
      replies: 4,
      disputed: 2,
      dispute_rate: 0.5,
    },
  ]);
});

test("a store that cannot be read is an error", () => {
  const trend = reviewTrend(join(tempDir("devd-review-trend-"), "missing.db"), D3, 2);
  expect(trend.ok).toBe(false);
});
