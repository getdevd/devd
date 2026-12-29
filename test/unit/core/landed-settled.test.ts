/** The landed list holds the settled landings and the expired ones, and no other. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 86_400_000;
const sha = (c: string) => c.repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

function rig() {
  const clock = new FakeClock(100 * DAY);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const land = (card: string, commit: string) =>
    store.recordLandingEvent(CardId.parse(card), "c", commit, { repo: "r" });
  const verdict = (card: string, commit: string, v: "PASS" | "FAIL") =>
    store.recordPmvVerdict(
      {
        card_id: CardId.parse(card),
        commit_sha: commit,
        verdict: v,
        criteria: JSON.stringify([{ n: 1, verdict: v, evidence: "e" }]),
      },
      USAGE,
    );
  const listed = () => store.landedCardsWithoutSession().map((r) => r.card);
  return { clock, store, land, verdict, listed };
}

describe("landedCardsWithoutSession", () => {
  test("lists a landing that a PASS or a later card.done settled, and no other", () => {
    const r = rig();
    r.land("A-1", sha("a"));
    r.land("A-2", sha("b"));
    r.verdict("A-2", sha("b"), "FAIL");
    r.land("A-3", sha("c"));
    r.verdict("A-3", sha("c"), "PASS");
    // A PASS for an earlier landing does not settle the newer one.
    r.land("A-4", sha("d"));
    r.verdict("A-4", sha("d"), "PASS");
    r.land("A-4", sha("e"));
    expect(r.listed()).toEqual(["A-3"]);
    r.store.appendEvent("card.done", { card: "A-1" });
    expect(r.listed()).toEqual(["A-1", "A-3"]);
  });

  test("lists an unsettled landing 3 days after its newest landing and verdict", () => {
    const r = rig();
    r.land("A-5", sha("f"));
    r.verdict("A-5", sha("f"), "FAIL");
    r.land("A-6", sha("1"));
    r.clock.advance(2 * DAY);
    r.verdict("A-6", sha("1"), "FAIL");
    r.clock.advance(2 * DAY);
    // A-5 is 4 days old with its verdict; A-6 has a verdict 2 days old.
    expect(r.listed()).toEqual(["A-5"]);
    r.clock.advance(2 * DAY);
    expect(r.listed()).toEqual(["A-5", "A-6"]);
  });

  test("a card with a live session is not listed", () => {
    const r = rig();
    r.land("A-7", sha("2"));
    r.store.appendEvent("card.done", { card: "A-7" });
    expect(r.listed()).toEqual(["A-7"]);
    insertOpen(r.store, {
      session_id: "00000000-0000-4000-8000-000000000007",
      name: "eng:A-7",
      role: "engineer",
      card_id: "A-7",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    expect(r.listed()).toEqual([]);
  });
});
