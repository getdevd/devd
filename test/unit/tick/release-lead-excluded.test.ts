/** A card that cannot start a verifier is out of the release plan: the next card leads. */
import { describe, expect, test } from "bun:test";
import { releaseRig } from "../../helpers/release-plan-rig.ts";
import { C1, C2, C3, C4 } from "../../helpers/verify-landed-world.ts";

/** Three cards of one installed release, the oldest first; every commit is in the tag. */
function three() {
  const t = releaseRig("1.0.0");
  t.land("A-1", C1);
  t.land("B-1", C2);
  t.land("C-1", C3);
  return t;
}

describe("the oldest card of a release cannot start", () => {
  test("C1: a stuck oldest card no longer holds the release", async () => {
    const t = three();
    for (const n of [1, 2, 3]) t.ended("A-1", C1, n);
    await t.w.run();
    expect(t.w.spawned).toHaveLength(1);
    const message = t.prompt(t.w.spawned[0]);
    expect(message).not.toContain("A-1");
    expect(message.indexOf("B-1")).toBeGreaterThan(-1);
    expect(message.indexOf("C-1")).toBeGreaterThan(message.indexOf("B-1"));
    expect(t.batches().map(t.cardsOf)).toEqual([["B-1", "C-1"]]);
    expect(t.skips().map((e) => e.data)).toEqual([
      { card: "A-1", commit: C1, release: "1.0.0", reason: "stuck" },
    ]);
    await t.w.run();
    expect(t.w.spawned).toHaveLength(1);
    expect(t.skips()).toHaveLength(1);
  });

  const cases: [string, string, (t: ReturnType<typeof three>) => void][] = [
    [
      "idle-pause",
      "idle-pause",
      (t) =>
        void t.w.store.appendEvent("verify.idle-paused", {
          card: "A-1",
          session: "gone",
          started: 1,
          seq: 1,
          commit: C1,
          reason: "idle",
        }),
    ],
    [
      "follow-up",
      "follow-up",
      (t) => {
        // An Engineer of the card that began after its landing builds a follow-up.
        t.w.clock.advance(60_000);
        const id = crypto.randomUUID();
        t.w.store.insertSession({
          session_id: id,
          name: "eng:A-1",
          role: "engineer",
          card_id: "A-1",
          project: "p",
          machine: "hq",
          runtime: "fake",
          handle: id,
          cwd: "/r",
          status: "running",
          started_at: t.w.clock.now(),
        });
        t.w.runner.status_.set(id, "running");
      },
    ],
    [
      "not-current",
      "not-current",
      (t) =>
        void t.w.store.appendEvent("card.landed", {
          card: "A-1",
          connection: "c",
          seq: 2,
          commit: C4,
          repos: [],
        }),
    ],
  ];
  for (const [name, reason, set] of cases) {
    test(`C2: an oldest card with ${name} is out of the plan`, async () => {
      const t = three();
      set(t);
      await t.w.run();
      expect(t.w.spawned).toHaveLength(1);
      expect(t.batches().map(t.cardsOf)).toEqual([["B-1", "C-1"]]);
      expect(t.prompt(t.w.spawned[0])).not.toContain("A-1 at");
      expect(t.skips().map((e) => [e.data.card, e.data.reason])).toEqual([["A-1", reason]]);
    });
  }

  test("C2: an oldest card whose last run ended by itself is out of the plan", async () => {
    const t = three();
    // The oldest card has its own session, which ended by itself and can be resumed.
    t.w.clock.advance(60_000);
    const session = t.w.verifierAt(t.w.clock.now());
    t.w.store.appendEvent("verify.started", {
      card: "A-1",
      commit: C1,
      round: 1,
      seq: 1,
      session,
    });
    t.w.runner.status_.set(session, "stopped");
    t.w.store.recordSessionExit(session, null);
    t.w.clock.advance(60_000);
    await t.w.run();
    expect(t.w.spawned).toHaveLength(1);
    expect(t.batches().map(t.cardsOf)).toEqual([["B-1", "C-1"]]);
    expect(t.skips().map((e) => [e.data.card, e.data.reason])).toEqual([["A-1", "resumable"]]);
    expect(t.w.resumed.map((r) => r.key)).toHaveLength(1);
  });

  test("C3: a stuck card is not a member of a later lead's session", async () => {
    const t = three();
    for (const n of [1, 2, 3]) t.ended("B-1", C2, n);
    await t.w.run();
    expect(t.w.spawned).toHaveLength(1);
    expect(t.batches().map(t.cardsOf)).toEqual([["A-1", "C-1"]]);
    expect(t.prompt(t.w.spawned[0])).not.toContain("B-1");
    expect(t.w.store.cardEventsOfKind("B-1", "verify.started")).toHaveLength(0);
    expect(t.w.store.eventsOfKind("verify.stuck").map((e) => e.data.card)).toEqual(["B-1"]);
    expect(t.skips().map((e) => [e.data.card, e.data.reason])).toEqual([["B-1", "stuck"]]);
  });
});
