/** A card whose release session is over with no verdict is checked in the next release. */
import { describe, expect, test } from "bun:test";
import { CardId } from "../../../src/core/ids.ts";
import { releaseRig } from "../../helpers/release-plan-rig.ts";
import { C1, C2, C3, C4 } from "../../helpers/verify-landed-world.ts";

const USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

describe("the release before skips nothing", () => {
  test("C4: a card whose session is over with no verdict is a candidate of the next release", async () => {
    const t = releaseRig("0.9.1029", [C1, C2, C3, C4]);
    t.land("A-1", C1);
    t.land("B-1", C2);
    t.land("C-1", C3);
    await t.w.run();
    expect(t.batches().map(t.cardsOf)).toEqual([["A-1", "B-1", "C-1"]]);
    // The session ends with a PASS for A only.
    t.w.clock.advance(1_000);
    t.w.store.recordPmvVerdict(
      { card_id: CardId.parse("A-1"), commit_sha: C1, verdict: "PASS", criteria: "[]" },
      USAGE,
    );
    t.endSessions("done");
    Object.assign(t.w.ctx, { version: "0.9.1030" });
    t.land("D-1", C4);
    // D landed since, and has a running verifier of its own, from an older release.
    t.w.clock.advance(1_000);
    const own = crypto.randomUUID();
    t.w.store.insertSession({
      session_id: own,
      name: "ver:D-1",
      role: "engineer",
      card_id: "D-1",
      project: "p",
      // Not on HQ: it holds none of the HQ verifier slots.
      machine: "w1",
      runtime: "fake",
      handle: own,
      cwd: "/r",
      status: "running",
      started_at: t.w.clock.now(),
      verifier: true,
    });
    t.w.runner.status_.set(own, "running");
    t.w.store.appendEvent("verify.started", {
      card: "D-1",
      commit: C4,
      round: 1,
      seq: 1,
      session: own,
    });

    await t.w.run();
    expect(t.w.spawned).toHaveLength(2);
    expect(t.batches().map(t.cardsOf)).toEqual([
      ["A-1", "B-1", "C-1"],
      ["B-1", "C-1"],
    ]);
    const message = t.prompt(t.w.spawned[1]);
    expect(message.indexOf("B-1")).toBeGreaterThan(-1);
    expect(message.indexOf("C-1")).toBeGreaterThan(message.indexOf("B-1"));
    expect(message).not.toContain("A-1");
    expect(message).not.toContain("D-1");
    const deferred = t.w.store.eventsOfKind("tick.deferral");
    expect(deferred.some((e) => String(e.data.error).includes("release before"))).toBe(false);
  });

  test("C5: each member counts its own ended runs", async () => {
    const t = releaseRig("1.0.0");
    t.land("A-1", C1);
    t.land("B-1", C2);
    for (let pass = 1; pass <= 3; pass++) {
      await t.w.run();
      expect(t.w.spawned).toHaveLength(pass);
      t.endSessions("idle");
    }
    await t.w.run();
    expect(t.w.spawned).toHaveLength(3);
    const rows = t.w.store.eventsOfKind("verify.ended");
    expect(rows).toHaveLength(6);
    for (const card of ["A-1", "B-1"]) {
      const sessions = rows.filter((e) => e.data.card === card).map((e) => e.data.session);
      expect(new Set(sessions).size).toBe(3);
    }
    expect(t.skips().map((e) => [e.data.card, e.data.reason])).toEqual([
      ["A-1", "stuck"],
      ["B-1", "stuck"],
    ]);
    expect(
      t.w.store
        .eventsOfKind("verify.stuck")
        .map((e) => e.data.card)
        .sort(),
    ).toEqual(["A-1", "B-1"]);
  });
});
