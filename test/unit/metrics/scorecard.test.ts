import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type CardRow, Store } from "../../../src/core/store.ts";
import type { GateEvent, ScoreInput } from "../../../src/metrics/report.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;

async function load() {
  const mod = await import("../../../src/metrics/report.ts").catch(() => null);
  expect(mod?.buildReport).toBeDefined();
  if (mod === null) throw new Error("src/metrics/report.ts does not load");
  return mod.buildReport;
}

function row(id: string, mergedDaysAgo: number | null = null): CardRow {
  return {
    card_id: CardId.parse(id),
    repo: "r",
    card_class: null,
    spawn_time: null,
    merge_time: mergedDaysAgo === null ? null : NOW - mergedDaysAgo * DAY,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  };
}

const ev = (kind: string, data: Record<string, unknown>): GateEvent => ({ kind, data });
const score = (over: Partial<ScoreInput> = {}): ScoreInput => ({
  now: NOW,
  ownerAsks: new Map(),
  bodies: new Map(),
  ...over,
});

describe("scorecard fields", () => {
  test("a seeded store gives each field its aggregate", async () => {
    const build = await load();
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(NOW));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const c = "MOX-1";
    store.upsertCard(row(c));
    const usage = {
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    };
    const sha = "a".repeat(40);
    store.recordPmvVerdict(
      { card_id: CardId.parse(c), commit_sha: sha, verdict: "FAIL", criteria: "c" },
      usage,
    );
    store.recordPmvVerdict(
      { card_id: CardId.parse(c), commit_sha: sha, verdict: "PASS", criteria: "c" },
      usage,
    );
    for (const round of [1, 2]) {
      const verdict = round === 1 ? "FAIL" : "PASS";
      store.addSpecReview({
        card_id: c,
        round,
        verdict,
        reply: "r",
        draft_sha256: "s",
        draft: "d",
      });
      seedSpecState(store, c, verdict, "d");
    }
    const finding = {
      id: "F1",
      severity: "major",
      file: "a.ts",
      line: 1,
      problem: "p",
      fix: "f",
      disposition: "blocking",
    };
    const review = (round: number, head: string) =>
      store.recordReviewVerdict({
        card_id: c,
        base_commit: "b".repeat(40),
        head_tree: head,
        round,
        verdict: "FAIL",
        findings: JSON.stringify([finding]),
      });
    review(1, "h1");
    review(2, "h1");
    review(3, "h1");
    review(4, "h2");
    // The waiver adds a synthetic PASS row for round 4; it is no fifth round.
    store.waiveFinding({
      card: c,
      finding: "F1",
      reason: "ok",
      session_id: null,
      caller_role: null,
    });
    store.appendEvent("verify.attempt", { card: c, outcome: "failed", error_code: "lint-failed" });
    store.appendEvent("verify.attempt", { card: c, outcome: "failed", error_code: "tests-failed" });
    store.appendEvent("verify.attempt", { card: c, outcome: "passed", error_code: null });
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: `eng:${c}`,
      to: "owner",
      text: "q",
    });
    const events = store
      .eventsOfKind(
        "pmv.verdict",
        "spec.review",
        "review.verdict",
        "review.finding-waived",
        "verify.attempt",
      )
      .map((e) => ({ kind: e.kind, data: e.data }));
    expect(typeof store.countCardOwnerAsks).toBe("function");
    const asks = new Map([[c, store.countCardOwnerAsks(CardId.parse(c))]]);
    const report = build([row(c)], {}, new Map(), events, () => null, score({ ownerAsks: asks }));
    store.close();
    expect(report.cards[0]?.scorecard).toEqual({
      pmv: ["FAIL", "PASS"],
      spec_rounds: 2,
      review_rounds: { h1: 3, h2: 1 },
      waivers: 1,
      verify_failures: { lint: 1, test: 1 },
      owner_asks: 1,
    });
  });

  test("unknown is null and a known zero is 0", async () => {
    const build = await load();
    const none = build([row("MOX-1")], {}, new Map(), [], () => null, score()).cards[0];
    expect(none?.scorecard).toEqual({
      pmv: null,
      spec_rounds: null,
      review_rounds: null,
      waivers: null,
      verify_failures: null,
      owner_asks: null,
    });
    const pass = [ev("pmv.verdict", { card: "MOX-1", verdict: "PASS" })];
    const some = build([row("MOX-1")], {}, new Map(), pass, () => null, score()).cards[0];
    expect(some?.scorecard.pmv).toEqual(["PASS"]);
    expect(some?.scorecard.review_rounds).toBeNull();
    expect(some?.scorecard.waivers).toBe(0);
  });
});

describe("defect rate", () => {
  const caused = (id: string) => `Fix.\n\nCaused by: ${id}`;

  test("counts defects on mature cards over the mature count", async () => {
    const build = await load();
    const rows = [
      row("MOX-1", 30),
      row("MOX-2", 30),
      row("MOX-3", 5),
      row("MOX-4", 5),
      row("MOX-5", 2),
    ];
    const bodies = new Map([
      ["MOX-3", caused("MOX-1")],
      ["MOX-5", caused("MOX-4")],
    ]);
    const { defects } = build(rows, {}, new Map(), [], () => null, score({ bodies }));
    expect(defects).toEqual({ defects: 1, mature_cards: 2, rate: 0.5 });
  });

  test("two later cards naming one card are two defects", async () => {
    const build = await load();
    const rows = [row("MOX-1", 30), row("MOX-2", 30), row("MOX-3", 20), row("MOX-4", 20)];
    const bodies = new Map([
      ["MOX-3", caused("MOX-1")],
      ["MOX-4", caused("MOX-1")],
    ]);
    const { defects } = build(rows.slice(0, 4), {}, new Map(), [], () => null, score({ bodies }));
    expect(defects).toEqual({ defects: 2, mature_cards: 4, rate: 0.5 });
  });

  test("two defects over two mature cards give a rate of 1", async () => {
    const build = await load();
    const rows = [row("MOX-1", 30), row("MOX-2", 30), row("MOX-3", null), row("MOX-4", null)];
    const bodies = new Map([
      ["MOX-3", caused("MOX-1")],
      ["MOX-4", caused("MOX-1")],
    ]);
    const { defects } = build(rows, {}, new Map(), [], () => null, score({ bodies }));
    expect(defects).toEqual({ defects: 2, mature_cards: 2, rate: 1 });
  });

  test("14 days is mature, 10 days is not, and an unrelated id adds nothing", async () => {
    const build = await load();
    const rows = [row("MOX-1", 14), row("MOX-2", 10), row("MOX-3", 1)];
    const bodies = new Map([["MOX-3", caused("MOX-99")]]);
    const { defects } = build(rows, {}, new Map(), [], () => null, score({ bodies }));
    expect(defects).toEqual({ defects: 0, mature_cards: 1, rate: 0 });
  });

  test("no mature card gives a null rate", async () => {
    const build = await load();
    const { defects } = build(
      [row("MOX-1", 10), row("MOX-2", null)],
      {},
      new Map(),
      [],
      () => null,
      score(),
    );
    expect(defects).toEqual({ defects: 0, mature_cards: 0, rate: null });
  });
});
