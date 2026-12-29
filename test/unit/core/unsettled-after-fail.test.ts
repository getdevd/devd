import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "a".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

function landedAndDone(verdict: "PASS" | "FAIL" | null): Store {
  const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  const s = res.value;
  s.appendEvent("card.landed", { card: "A-1", connection: "c", seq: 1, commit: COMMIT, repos: [] });
  s.appendEvent("card.done", { card: "A-1" });
  if (verdict !== null)
    s.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: COMMIT,
        verdict,
        criteria: JSON.stringify([{ n: 1, verdict, evidence: "x" }]),
      },
      USAGE,
    );
  return s;
}

describe("hasUnsettledLanding after card.done", () => {
  test("a FAIL verdict for the landing reopens it", () => {
    expect(landedAndDone("FAIL").hasUnsettledLanding("A-1")).toBe(true);
  });
  test("a PASS verdict leaves it settled", () => {
    expect(landedAndDone("PASS").hasUnsettledLanding("A-1")).toBe(false);
  });
  test("no verdict leaves it settled", () => {
    expect(landedAndDone(null).hasUnsettledLanding("A-1")).toBe(false);
  });
  test("a card with no landing is not unsettled", () => {
    const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
    if (!res.ok) throw new Error(res.error.kind);
    expect(res.value.hasUnsettledLanding("A-1")).toBe(false);
  });
});
