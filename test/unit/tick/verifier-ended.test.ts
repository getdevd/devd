import { describe, expect, test } from "bun:test";
import { recordVerifyStarted } from "../../../src/flow/rounds.ts";
import { verifyLanded } from "../../../src/tick/verify-landed.ts";
import { C1, NOW, world } from "../../helpers/verify-landed-world.ts";

type World = ReturnType<typeof world>;
const SEC = 1000;

/** The text that a verifier gets after a run of `seconds` s ended by itself, written out in full. */
const facts = (seconds: number) =>
  `Your last run for A-1 at ${C1.slice(0, 12)} ended after ${seconds} s with no verdict. ` +
  "The command that was running may have ended your session: do not run it the same way again. " +
  "Report one entry for each of your criteria now. " +
  "If a criterion's own command ends the session, give that criterion FAIL with the command as evidence.";

/** A landed card with one verifier session S that has started, and has not ended. */
function started() {
  const w = world();
  w.engineer();
  w.land(C1);
  const s = w.verifierAt(NOW);
  recordVerifyStarted(w.store, "A-1", s, { commit: C1, seq: 1 });
  return { w, s };
}

/** The session ends after `seconds` s of its current run, by itself unless `stop` says who stopped it. */
function end(w: World, s: string, seconds: number, stop?: { actor: string; reason: string }) {
  w.clock.advance(seconds * SEC);
  if (stop === undefined) w.store.recordSessionExit(s, null);
  else w.store.recordSessionExit(s, "stop", undefined, stop);
}

/** The session is resumed, as the resume seam of the real tick does, and then ends after `seconds` s. */
function runAgain(w: World, s: string, seconds: number) {
  w.clock.advance(SEC);
  expect(w.store.markSessionResumed(s)).toBe(true);
  end(w, s, seconds);
}

const ended = (w: World) => w.store.eventsOfKind("verify.ended");
const starts = (w: World) => w.store.eventsOfKind("verify.started");
const spawns = (w: World) => w.spawned.filter((a) => a.includes("--verifier"));

describe("a verifier run that ends by itself", () => {
  test("is recorded once per run", async () => {
    const { w, s } = started();
    end(w, s, 30);
    const at = w.store.getSession(s)?.started_at;
    await w.run();
    expect(ended(w)).toHaveLength(1);
    expect(ended(w)[0]?.data).toEqual({
      card: "A-1",
      commit: C1,
      seq: 1,
      session: s,
      run_start: at ?? -1,
      seconds: 30,
      exit_reason: null,
      stop_actor: null,
    });
    await w.run();
    expect(ended(w)).toHaveLength(1);
    // The session is resumed and ends again: a new run, a new row.
    runAgain(w, s, 12);
    await w.run();
    expect(ended(w)).toHaveLength(2);
    expect(ended(w)[1]?.data.seconds).toBe(12);
    expect(ended(w)[1]?.data.run_start).toBe(w.store.getSession(s)?.resumed_at ?? -1);
    expect(starts(w)).toHaveLength(1);
  });

  test("is resumed with the facts of its end, not replaced", async () => {
    const { w, s } = started();
    end(w, s, 30);
    await w.run();
    const at = w.store.getSession(s)?.started_at;
    expect(w.resumed).toEqual([{ key: `verify-continue:${s}:${at}`, message: facts(30) }]);
    expect(w.store.hasTickAct(`verify-continue:${s}:${at}`)).toBe(true);
    expect(spawns(w)).toHaveLength(0);
  });

  test("a verifier stopped by a lead keeps today's handling", async () => {
    const { w, s } = started();
    end(w, s, 30, { actor: "tl:p", reason: "check" });
    await w.run();
    expect(ended(w)[0]?.data.stop_actor).toBe("tl:p");
    expect(spawns(w)).toHaveLength(1);
    expect(spawns(w)[0]?.join(" ")).not.toContain("Your last run");
    expect(w.resumed).toHaveLength(0);
  });

  test("a verifier that waits is left alone", async () => {
    const { w, s } = started();
    end(w, s, 30);
    w.store.appendEvent("tick.wait-stop", {
      session: s,
      card: "A-1",
      project: "p",
      until: NOW + 3_600_000,
      reason: "a deploy",
    });
    await w.run();
    expect(spawns(w)).toHaveLength(0);
    expect(w.resumed).toHaveLength(0);
    expect(ended(w)).toHaveLength(0);
  });

  test("the cap counts the runs of one session", async () => {
    const { w, s } = started();
    end(w, s, 30);
    await w.run();
    expect(w.resumed).toHaveLength(1);
    runAgain(w, s, 20);
    await w.run();
    expect(w.resumed).toHaveLength(2);
    runAgain(w, s, 10);
    await w.run();
    expect(w.resumed).toHaveLength(2);
    expect(spawns(w)).toHaveLength(0);
    // The give-up is the blocker of the TL, with no message.
    expect(w.told).toHaveLength(0);
    expect(w.store.listBlockers()).toHaveLength(1);
    const text = w.store.listBlockers()[0]?.detail ?? "";
    expect(w.store.listBlockers()[0]?.owner).toBe("tl:p");
    expect(text.split("\n").filter((l) => l.startsWith("- run "))).toEqual([
      "- run 1: ended after 30 s, exit reason none",
      "- run 2: ended after 20 s, exit reason none",
      "- run 3: ended after 10 s, exit reason none",
    ]);
    expect(w.store.eventsOfKind("verify.stuck")).toHaveLength(1);
    expect(starts(w)).toHaveLength(1);
    await w.run();
    expect(w.store.listBlockers()).toHaveLength(1);
    w.store.reopenVerification("A-1", "a person looked", "tl:p");
    await w.run();
    expect(w.resumed).toHaveLength(3);
    expect(spawns(w)).toHaveLength(0);
  });

  test("an end older than the current run does not hold back a reopened landing", async () => {
    const { w, s } = started();
    end(w, s, 30);
    await w.run();
    expect(w.resumed).toHaveLength(1);
    // The resume took effect; the run reported and ended; the landing was reopened.
    w.clock.advance(SEC);
    expect(w.store.markSessionResumed(s)).toBe(true);
    w.clock.advance(SEC);
    w.report(C1, "FAIL");
    w.clock.advance(SEC);
    w.store.recordSessionExit(s, null);
    w.store.reopenVerification("A-1", "a person looked", "tl:p");
    w.clock.advance(SEC);
    await w.run();
    expect(spawns(w)).toHaveLength(1);
    expect(w.resumed).toHaveLength(1);
    expect(ended(w)).toHaveLength(1);
  });

  for (const throws of [false, true]) {
    test(`a resume that ${throws ? "throws" : "stores no act"} falls back to a spawn that carries the facts`, async () => {
      const { w, s } = started();
      end(w, s, 30);
      await verifyLanded(w.ctx, "p", async () => {
        if (throws) throw new Error("resume refused");
      });
      expect(spawns(w)).toHaveLength(1);
      const argv = spawns(w)[0] ?? [];
      const prompt = argv[argv.indexOf("--prompt") + 1] ?? "";
      expect(prompt.startsWith(facts(30))).toBe(true);
      expect(prompt).toContain("Verify the landed card A-1");
    });
  }
});
