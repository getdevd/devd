/**
 * The pre-start check reads a card's spec reviews under the same key as the start rule. The tracker
 * gives the bare id; reviews made through the card key live under the key, and an older bare-id
 * row must not hide them.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { bareIdCompat, setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { specKey } from "../../../src/tick/finish.ts";
import type { OpenConnection } from "../../../src/trackers/cards.ts";
import { keyIn } from "../../../src/trackers/cards.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { world } from "../../helpers/verify-landed-world.ts";

const TEXT = "## Acceptance criteria\n\nC1 | kind: pre-merge | run: `true` | assert: ok\n";
const SHA = createHash("sha256").update(TEXT).digest("hex");
const OPEN = {
  connection: {
    kind: "file",
    file: "cards.json",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  },
  name: "c",
} satisfies Pick<OpenConnection, "connection" | "name">;
let was = false;
beforeEach(() => {
  was = bareIdCompat();
  setBareIdCompat(false);
});
afterEach(() => setBareIdCompat(was));

const review = (card_id: string, verdict: "PASS" | "FAIL") => ({
  card_id,
  round: 1,
  verdict,
  reply: verdict,
  draft_sha256: SHA,
  draft: null,
});

test("a PASS under the card key counts even when a later bare-id FAIL exists", () => {
  const w = world();
  const key = keyIn(OPEN, "AGX-349");
  expect(key).not.toBe("AGX-349");
  w.store.addSpecReview(review(key, "PASS"));
  seedSpecState(w.store, key, "PASS", TEXT);
  w.store.addSpecReview(review("AGX-349", "FAIL"));
  seedSpecState(w.store, "AGX-349", "FAIL", TEXT);
  expect(specKey(w.ctx, OPEN, "AGX-349")).toBe(key);
  expect(w.store.specPassed(specKey(w.ctx, OPEN, "AGX-349"))).toBe(true);
});

test("a card with reviews only under its bare id still reads them", () => {
  const w = world();
  w.store.addSpecReview(review("AGX-350", "PASS"));
  seedSpecState(w.store, "AGX-350", "PASS", TEXT);
  expect(specKey(w.ctx, OPEN, "AGX-350")).toBe("AGX-350");
  expect(w.store.specPassed(specKey(w.ctx, OPEN, "AGX-350"))).toBe(true);
});

test("a FAIL under the card key is still a refusal", () => {
  const w = world();
  w.store.addSpecReview(review(keyIn(OPEN, "AGX-351"), "FAIL"));
  seedSpecState(w.store, keyIn(OPEN, "AGX-351"), "FAIL", TEXT);
  expect(w.store.specPassed(specKey(w.ctx, OPEN, "AGX-351"))).toBe(false);
});
