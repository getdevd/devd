import { describe, expect, test } from "bun:test";
import { CardId } from "../../../src/core/ids.ts";
import { messagesOfKind } from "../../helpers/alarm-messages.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};
const REASON = "the change is not deployed: /version shows an older commit";

type World = ReturnType<typeof world>;
/** Stores the report; a store that refuses the verdict fails by assertion, not by a throw. */
const store = (w: World, verdict: "FAIL" | "CANNOT_JUDGE", mixed: boolean) => {
  let stored = false;
  try {
    w.store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: C1,
        verdict,
        criteria: JSON.stringify([
          {
            n: 2,
            verdict: mixed ? "FAIL" : "CANNOT_JUDGE",
            evidence: mixed ? "GET /health gave 500" : REASON,
          },
          { n: 3, verdict: mixed ? "CANNOT_JUDGE" : "PASS", evidence: mixed ? REASON : "ok" },
        ]),
      },
      USAGE,
    );
    stored = true;
  } catch {
    stored = false;
  }
  expect(stored).toBe(true);
};

const told = (w: { store: Parameters<typeof messagesOfKind>[0] }) =>
  messagesOfKind(w.store, "pmv-cannot-judge", "tl:p");

async function landedWithVerifier() {
  const w = world();
  w.engineer();
  w.land(C1);
  await w.run();
  return w;
}

const blockerOf = (w: World) =>
  w.store
    .listBlockers({ card: "A-1", all: true })
    .filter((b) => b.cause === "criteria cannot be judged");

describe("verifyLanded: CANNOT_JUDGE", () => {
  test("opens one blocker with the criterion and reason, and uses no round", async () => {
    const w = await landedWithVerifier();
    const eventsBefore = w.store.eventsOfKind("card.moved").length;
    store(w, "CANNOT_JUDGE", false);
    await w.run();
    await w.run();
    expect(w.told).toHaveLength(0);
    const open = blockerOf(w);
    expect(open).toHaveLength(1);
    expect(open[0]?.detail).toContain("criterion 2");
    expect(open[0]?.detail).toContain(REASON);
    expect(open[0]?.detail).not.toContain("criterion 3");
    expect(w.resumed).toHaveLength(0);
    expect(w.store.eventsOfKind("pmv.verdict").filter((e) => e.data.verdict === "FAIL")).toEqual(
      [],
    );
    expect(w.store.hasCardDone("A-1")).toBe(false);
    expect(w.store.eventsOfKind("card.moved")).toHaveLength(eventsBefore);
    expect(w.live()).toEqual([]);
    expect(w.errors()).toEqual([]);
  });

  test("a reopen lets the next report open a blocker again", async () => {
    const w = await landedWithVerifier();
    store(w, "CANNOT_JUDGE", false);
    await w.run();
    w.store.appendEvent("verify.reopened", { card: "A-1", reason: "deployed", by: "tl" });
    await w.run();
    store(w, "CANNOT_JUDGE", false);
    await w.run();
    expect(blockerOf(w).length).toBeGreaterThanOrEqual(1);
    expect(blockerOf(w).filter((b) => b.state !== "closed")).toHaveLength(1);
  });

  test("a report with a FAIL is a failed round that lists only the FAIL criterion", async () => {
    const w = await landedWithVerifier();
    store(w, "FAIL", true);
    await w.run();
    expect(w.resumed).toHaveLength(1);
    const message = w.resumed[0]?.message ?? "";
    expect(message).toContain("criterion 2: GET /health gave 500");
    expect(message).not.toContain("criterion 3");
    expect(message).toContain("round 1 of 3");
    expect(told(w)).toHaveLength(0);
  });

  test("the supervised local path opens the blocker once and resumes no Engineer", async () => {
    const w = await landedWithVerifier();
    store(w, "CANNOT_JUDGE", false);
    const mod = await import("../../../src/tick/verify-landed.ts").catch(() => null);
    expect(mod?.repairLocalLanding).toBeDefined();
    const resume = async (_p: string, s: { key: string }, message: string) => {
      w.resumed.push({ key: s.key, message });
    };
    for (let i = 0; i < 2; i++)
      expect(await mod?.repairLocalLanding(w.ctx, "p", "A-1", C1, resume)).toBe(true);
    expect(blockerOf(w)).toHaveLength(1);
    expect(w.resumed).toHaveLength(0);
  });
});
