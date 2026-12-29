import { expect, test } from "bun:test";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const HOUR = 3_600_000;
type World = ReturnType<typeof world>;

/** A landed card whose verifier was stopped for a wait with two hours left. */
function waiting() {
  const w = world();
  const eng = w.engineer();
  w.land(C1);
  const verifier = w.verifierAt(w.clock.now() - 1);
  w.store.recordSessionExit(verifier, null);
  const stopId = w.store.appendEvent("tick.wait-stop", {
    session: verifier,
    card: "A-1",
    project: "p",
    until: w.clock.now() + 2 * HOUR,
    reason: "access",
    rule: "waiting",
  });
  const engStop = w.store.appendEvent("tick.wait-stop", {
    session: eng,
    card: "A-1",
    project: "p",
    until: w.clock.now() + 2 * HOUR,
    reason: "engineer wait",
    rule: "waiting",
  });
  return { w, verifier, eng, stopId: Number(stopId), engStop: Number(engStop) };
}

const starts = (w: World) => w.spawned.filter((a) => a.includes("--verifier")).length;
const closes = (w: World) => w.store.eventsOfKind("tick.stop-closed");

test("a reopen after the wait stop closes it once and starts one new verifier", async () => {
  const { w, verifier, stopId } = waiting();
  await w.run();
  expect(starts(w)).toBe(0);
  expect(closes(w)).toHaveLength(0);

  w.store.reopenVerification("A-1", "access is set up", "tl");
  await w.run();
  const closed = closes(w).filter((e) => e.data.stop === stopId);
  expect(closed).toHaveLength(1);
  expect(closed[0]?.data.reason).toBe("reopened");
  expect(closed[0]?.data.session).toBe(verifier);
  expect(starts(w)).toBe(1);

  await w.run();
  expect(closes(w).filter((e) => e.data.reason === "reopened")).toHaveLength(1);
  expect(starts(w)).toBe(1);
});

test("a reopen older than the stop closes nothing", async () => {
  const w = world();
  w.engineer();
  w.land(C1);
  w.store.reopenVerification("A-1", "earlier", "tl");
  const verifier = w.verifierAt(w.clock.now() - 1);
  w.store.recordSessionExit(verifier, null);
  w.store.appendEvent("tick.wait-stop", {
    session: verifier,
    card: "A-1",
    project: "p",
    until: w.clock.now() + 2 * HOUR,
    reason: "access",
    rule: "waiting",
  });
  await w.run();
  expect(closes(w)).toHaveLength(0);
  expect(starts(w)).toBe(0);
});

test("the wait stop of an Engineer of the card stays open", async () => {
  const { w, eng, engStop } = waiting();
  w.store.reopenVerification("A-1", "access is set up", "tl");
  await w.run();
  expect(closes(w).some((e) => e.data.stop === engStop)).toBe(false);
  const { openWaitStops } = await import("../../../src/tick/open-wait.ts");
  expect(openWaitStops(w.ctx).has(eng)).toBe(true);
});
