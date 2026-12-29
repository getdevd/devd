import { describe, expect, test } from "bun:test";
import { CardId } from "../../../src/core/ids.ts";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

const MIN = 60_000;
const USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};
type World = ReturnType<typeof world>;

/** A landed card; the verifier of the world is started by the first pass. */
function landed() {
  const w = world();
  w.engineer();
  w.land(C1);
  return w;
}

const cannotJudge = (w: World, commit = C1) =>
  w.store.recordPmvVerdict(
    {
      card_id: CardId.parse("A-1"),
      commit_sha: commit,
      verdict: "CANNOT_JUDGE",
      criteria: JSON.stringify([
        { n: 2, verdict: "CANNOT_JUDGE", evidence: "the sign-in is not set up" },
        { n: 3, verdict: "PASS", evidence: "ok" },
      ]),
    },
    USAGE,
  );
const verifierStarts = (w: World) => w.spawned.filter((a) => a.includes("--verifier")).length;
const blockers = (w: World) =>
  w.store
    .listBlockers({ card: "A-1", all: true })
    .filter((b) => b.cause === "criteria cannot be judged");

/** Ends the verifier the world started, so the next report can be stored. */
const endVerifier = (w: World) => {
  for (const r of w.store.runningSessions())
    if (r.verifier === true) w.store.recordSessionExit(r.session_id, null);
};

/** A CANNOT_JUDGE verdict on a commit, after the first verifier ended and 48 hours of passes. */
async function settled() {
  const w = landed();
  await w.run();
  endVerifier(w);
  cannotJudge(w);
  const before = verifierStarts(w);
  for (let i = 0; i < 300; i++) {
    await w.run();
    w.clock.advance(10 * MIN);
  }
  return { w, before };
}

describe("verifyLanded: no second run after CANNOT_JUDGE", () => {
  test("48 hours and 300 passes order no verifier; one blocker holds the criterion and reason", async () => {
    const { w, before } = await settled();
    expect(verifierStarts(w)).toBe(before);
    expect(w.store.eventsOfKind("verify.reopened")).toHaveLength(0);
    const open = blockers(w);
    expect(open).toHaveLength(1);
    expect(open[0]?.detail).toContain("criterion 2");
    expect(open[0]?.detail).toContain("the sign-in is not set up");
    expect(open[0]?.detail).not.toContain("criterion 3");
    expect(w.resumed).toHaveLength(0);
  });

  test("a reopen by a person orders the verifier on the next pass", async () => {
    const { w, before } = await settled();
    w.store.reopenVerification("A-1", "the sign-in is set up", "tl");
    await w.run();
    expect(verifierStarts(w)).toBe(before + 1);
  });

  test("a new landing of the card orders a verifier", async () => {
    const { w, before } = await settled();
    w.land(C2);
    w.shown.body = C2;
    await w.run();
    expect(verifierStarts(w)).toBe(before + 1);
  });

  test("a waiver is not refused once the blocker is stored, and settles the card", async () => {
    const { w } = await settled();
    expect(w.store.undeliveredCannotJudge("A-1", C1)).toBeNull();
  });

  test("a waiver is refused until the blocker exists", async () => {
    const w = landed();
    await w.run();
    endVerifier(w);
    cannotJudge(w);
    expect(w.store.undeliveredCannotJudge("A-1", C1)).not.toBeNull();
    await w.run();
    expect(w.store.undeliveredCannotJudge("A-1", C1)).toBeNull();
  });

  test("the removed reopen names do not exist in the source", async () => {
    const text = await Bun.file("src/tick/verify-landed.ts").text();
    expect(text).not.toContain("AUTO_REOPEN_AFTER_MS");
    expect(text).not.toContain("MAX_AUTO_REOPENS");
  });
});
