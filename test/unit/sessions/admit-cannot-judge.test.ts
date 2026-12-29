import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { hasLanding } from "../../../src/sessions/admit.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "a".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

function landed(verdict: "FAIL" | "CANNOT_JUDGE") {
  const opened = Store.open(join(tempDir(), "d.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const card = CardId.parse("A-1");
  store.recordMerge({ card_id: card, repo: "/r", merge_time: 1, card_class: "1-3" });
  store.recordLanding(card, SHA);
  let stored = false;
  try {
    store.recordPmvVerdict(
      {
        card_id: card,
        commit_sha: SHA,
        verdict,
        criteria: JSON.stringify([{ n: 1, verdict, evidence: "why" }]),
      },
      USAGE,
    );
    stored = true;
  } catch {
    stored = false;
  }
  expect(stored).toBe(true);
  return store;
}

test("a CANNOT_JUDGE report leaves the card landed, and a FAIL reopens it", () => {
  expect(hasLanding(landed("CANNOT_JUDGE"), "A-1")).toBe(true);
  expect(hasLanding(landed("FAIL"), "A-1")).toBe(false);
});
