import { describe, expect, test } from "bun:test";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { stopSessionLocked } from "../../../src/sessions/lifecycle.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const MIN = 60_000;
const HQ_TEXT =
  "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live on HQ.\n   host: hq\n   run: x\n   pass: y\n";

type W = ReturnType<typeof world>;

/** A world with a running verifier of A-1 that stated a 35-minute wait, and B-1 landed. */
function waitingWorld() {
  const w = world();
  for (const card of ["A-1", "B-1"])
    w.store.saveCardText({
      card_id: LinearId.parse(card),
      connection: "c",
      title: "T",
      description: HQ_TEXT,
      saved_at: 2,
    });
  for (const card of ["A-1", "B-1"]) seedSpecState(w.store, LinearId.parse(card), "PASS");
  // Both cards are In Review in devd's own stage.
  for (const card of ["A-1", "B-1"])
    w.store.setCardStage(card, w.store.cardStage(card), "in_review", "seed", { connection: "c" });
  w.land(C1);
  // The tracker knows both cards, so a resume can read the state of A-1.
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "In Review", "T", HQ_TEXT);
  fake.put("B-1", "In Review", "T", HQ_TEXT);
  Object.assign(w.ctx, { tracker: fakeFactory({ c: fake }).factory });
  // The verifier is started from the card's Engineer session, which has ended.
  w.store.recordSessionExit(w.engineer(), null);
  const first = w.verifierAt(1_000);
  w.store.setWait(first, "the hourly gap step", 35);
  return { w, first };
}

const pass = (w: W) => {
  w.ctx.tally = newTally();
  return produceRules("p", w.ctx);
};
const verifiers = (w: W) =>
  w.store
    .runningSessions()
    .filter((r) => r.verifier === true)
    .map((r) => r.card_id);

/** B-1 lands, so its verifier is asked for on HQ. */
function landSecond(w: W) {
  const id = CardId.parse("B-1");
  w.store.recordMerge({
    card_id: id,
    repo: w.ctx.config.projects?.p?.repo ?? "r",
    merge_time: 1,
    card_class: "1-3",
  });
  w.store.appendEvent("card.landed", {
    card: "B-1",
    connection: "c",
    seq: 1,
    commit: C1,
    repos: [],
  });
  w.store.recordLanding(id, C1);
  // The verifier is started from the card's Engineer session, which has ended.
  const eng = crypto.randomUUID();
  w.store.insertSession({
    session_id: eng,
    name: "eng:B-1",
    role: "engineer",
    card_id: "B-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: eng,
    cwd: w.ctx.env.HOME ?? "/",
    status: "running",
    started_at: 1_000,
  });
  w.store.recordSessionExit(eng, null);
}

describe("a verifier in a timed wait", () => {
  test("holds no slot, lets a second verifier start, and resumes when the slot is free", async () => {
    const { w, first } = waitingWorld();
    landSecond(w);
    await pass(w);
    expect(w.store.getSession(first)?.status).toBe("gone");
    expect(w.spawned).toHaveLength(1);
    expect(w.spawned[0]).toContain("B-1");
    expect(verifiers(w)).toEqual(["B-1"]);
    // The wait is over, the second verifier still holds the only slot.
    w.clock.advance(36 * MIN);
    await pass(w);
    expect(w.spawned).toHaveLength(1);
    expect(verifiers(w)).toEqual(["B-1"]);
    expect(w.store.getSession(first)?.status).toBe("gone");
    // The second verifier ends: the tick resumes the first.
    const second = w.store.runningSessions().find((r) => r.verifier === true);
    w.store.recordSessionExit(second?.session_id ?? "", null);
    await pass(w);
    expect(w.store.getSession(first)?.status).toBe("running");
    expect(w.spawned).toHaveLength(1);
  });

  test("a stop by hand is resumed after the deadline, not before", async () => {
    const { w, first } = waitingWorld();
    const stopped = await stopSessionLocked(first, w.ctx.life);
    expect(stopped.ok).toBe(true);
    expect(w.store.eventsOfKind("tick.wait-stop").at(-1)?.data.hand).toBe(true);
    await pass(w);
    expect(w.spawned).toHaveLength(0);
    expect(w.store.getSession(first)?.status).toBe("gone");
    w.clock.advance(36 * MIN);
    await pass(w);
    expect(w.spawned).toHaveLength(0);
    expect(w.store.getSession(first)?.status).toBe("running");
    const stop = w.store.eventsOfKind("tick.wait-stop").at(-1);
    const resumes = w.store.eventsOfKind("session.resume").filter((e) => e.data.stop === stop?.id);
    expect(resumes).toHaveLength(1);
    expect(resumes[0]?.data.session).toBe(first);
  });

  test("a verifier that exits on its own during its wait is resumed after it", async () => {
    const { w, first } = waitingWorld();
    w.store.recordSessionExit(first, null);
    await pass(w);
    expect(w.spawned).toHaveLength(0);
    w.clock.advance(36 * MIN);
    await pass(w);
    expect(w.store.getSession(first)?.status).toBe("running");
    const stop = w.store.eventsOfKind("tick.wait-stop").at(-1);
    expect(
      w.store.eventsOfKind("session.resume").filter((e) => e.data.stop === stop?.id),
    ).toHaveLength(1);
  });

  test("a stop by hand of a parked card is not resumed", async () => {
    const { w, first } = waitingWorld();
    await stopSessionLocked(first, w.ctx.life);
    recordPark(w.store, { card: "A-1", project: "p", reason: "owner", by: "owner", until: null });
    w.clock.advance(36 * MIN);
    await pass(w);
    expect(w.spawned).toHaveLength(0);
    expect(w.store.getSession(first)?.status).toBe("gone");
    expect(w.store.eventsOfKind("tick.wait-resume")).toHaveLength(0);
  });
});
