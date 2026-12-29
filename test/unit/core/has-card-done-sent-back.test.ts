import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(): Store {
  const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

describe("hasCardDone after a verifier send-back or reopen", () => {
  test("a send-back after the card.done makes the card not done", () => {
    const s = open();
    s.appendEvent("card.landed", { card: "A-1" });
    s.appendEvent("card.done", { card: "A-1" });
    s.appendEvent("verify.sent-back", { card: "A-1", commit: "c1", round: 1 });
    expect(s.hasCardDone("A-1")).toBe(false);
  });

  test("a reopen after the card.done makes the card not done", () => {
    const s = open();
    s.appendEvent("card.landed", { card: "A-1" });
    s.appendEvent("card.done", { card: "A-1" });
    s.reopenVerification("A-1", "cannot judge", "tl");
    expect(s.hasCardDone("A-1")).toBe(false);
  });

  test("a new card.done after the send-back makes the card done again", () => {
    const s = open();
    s.appendEvent("card.landed", { card: "A-1" });
    s.appendEvent("card.done", { card: "A-1" });
    s.appendEvent("verify.sent-back", { card: "A-1", commit: "c1", round: 1 });
    s.appendEvent("card.done", { card: "A-1" });
    expect(s.hasCardDone("A-1")).toBe(true);
  });

  test("with no verify event the card stays done; another card's send-back is ignored", () => {
    const s = open();
    s.appendEvent("card.landed", { card: "A-1" });
    s.appendEvent("card.done", { card: "A-1" });
    s.appendEvent("verify.sent-back", { card: "B-1", commit: "c1", round: 1 });
    expect(s.hasCardDone("A-1")).toBe(true);
  });
});
