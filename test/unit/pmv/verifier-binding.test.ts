import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type PmvVerdictInput, Store } from "../../../src/core/store.ts";
import { failedRounds } from "../../../src/flow/rounds.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { seedVerifier, VERIFIER_SESSION } from "../../helpers/verifier-seed.ts";

const CARD = CardId.parse("A-1");
const C1 = "a".repeat(40);
const C2 = "b".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const ENGINEER = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000c2";

function world() {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error("no store");
  const store = opened.value;
  store.insertSession({
    session_id: ENGINEER,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  const land = (seq: number, commit: string) =>
    store.appendEvent("card.landed", { card: "A-1", connection: "c", seq, commit, repos: [] });
  return { store, land };
}

describe("who may report a verdict", () => {
  test("only the verifier started for the newest landing and commit", () => {
    const { store, land } = world();
    seedVerifier(store, "A-1", C1);
    expect(store.verifierRefusal(VERIFIER_SESSION, "A-1", C1)).toBeNull();
    // An Engineer is no verifier, and a verifier of another card is refused.
    expect(store.verifierRefusal(ENGINEER, "A-1", C1)).toContain("not the verifier");
    expect(store.verifierRefusal(VERIFIER_SESSION, "B-2", C1)).toContain("not the verifier");
    // A later landing makes the earlier verifier's report stale.
    land(2, C2);
    expect(store.verifierRefusal(VERIFIER_SESSION, "A-1", C2)).toContain("newest landing");
  });

  test("an older live verifier cannot report for the landing of a newer one", () => {
    const { store, land } = world();
    seedVerifier(store, "A-1", C1);
    land(2, C2);
    seedVerifier(store, "A-1", C2, OTHER);
    expect(store.verifierRefusal(OTHER, "A-1", C2)).toBeNull();
    // Both run; the older one started for seq 1 and so has no start for this landing.
    expect(store.verifierRefusal(VERIFIER_SESSION, "A-1", C2)).toContain("newest landing");
  });

  test("a refused report stores nothing, and an ended verifier is refused", () => {
    const { store } = world();
    seedVerifier(store, "A-1", C1);
    const row: PmvVerdictInput = { card_id: CARD, commit_sha: C1, verdict: "PASS", criteria: "[]" };
    expect(() => store.recordPmvVerdict(row, USAGE, 1, ENGINEER)).toThrow("not the verifier");
    expect(store.getPmvVerdict("A-1", C1)).toBeNull();
    expect(store.recordPmvVerdict(row, USAGE, 1, VERIFIER_SESSION)).toEqual({ stored: true });
    store.recordSessionExit(VERIFIER_SESSION, null);
    expect(store.verifierRefusal(VERIFIER_SESSION, "A-1", C1)).toContain("ended");
  });
});

describe("failed rounds", () => {
  test("a landing that keeps the primary commit is a round of its own", () => {
    const { store, land } = world();
    const fail = (seq: number) => {
      land(seq, C1);
      store.recordPmvVerdict(
        { card_id: CARD, commit_sha: C1, verdict: "FAIL", criteria: "[]" },
        USAGE,
        seq,
      );
    };
    fail(1);
    expect(failedRounds(store, "A-1")).toBe(1);
    fail(2);
    expect(failedRounds(store, "A-1")).toBe(2);
    // A second report of the same landing is not another round.
    store.recordPmvVerdict(
      { card_id: CARD, commit_sha: C1, verdict: "FAIL", criteria: "[]" },
      USAGE,
      2,
    );
    expect(failedRounds(store, "A-1")).toBe(2);
  });
});
