/**
 * The idle limit through the real tick pass (default, zero, and the card kept In Progress): a real tmux Engineer in a real
 * git repo, a temporary HOME, the shell runner stub and the fake clock of `no-progress-run.ts`.
 * No model call is made.
 */
import { describe, expect, test } from "bun:test";

const MIN = 60_000;

/** The replay helpers, loaded inside the test so a base without them fails by assertion. */
async function replay() {
  const mod = await import("../../helpers/no-progress-run.ts");
  expect(mod.openTickWorld).toBeDefined();
  return { openTickWorld: mod.openTickWorld, land: mod.land, stops: mod.stops };
}

describe("the idle limit through the real tick pass", () => {
  test("the default idle limit is 10 minutes", async () => {
    const { openTickWorld, stops } = await replay();
    const world = await openTickWorld();
    try {
      const { id } = await world.spawnEngineer("A-4");
      await world.pass();
      world.clock.advance(9 * MIN);
      await world.pass();
      expect(world.life.store.getSession(id)?.status).toBe("running");
      world.clock.advance(2 * MIN);
      await world.pass();
      // The idle limit sends one nudge; the stop follows after the nudge window.
      expect(world.life.store.getSession(id)?.status).toBe("running");
      expect(stops(world.life.store, id)).toEqual([]);
      // The Engineer reads its inbox and goes on ignoring the nudge.
      world.life.store.ackMessages(
        world.life.store.pendingMessages([`eng:A-4`]).map((m) => m.id),
        [`eng:A-4`],
      );
      world.clock.advance(6 * MIN);
      await world.pass();
      expect(world.life.store.getSession(id)?.status).toBe("gone");
      expect(stops(world.life.store, id)).toEqual(["idle 10 minutes"]);
    } finally {
      await world.close();
    }
  }, 60000);

  test("a zero limit turns the idle rule off", async () => {
    const { openTickWorld, stops } = await replay();
    const world = await openTickWorld({ watchdog: { idle_minutes: 0 } });
    try {
      const { id } = await world.spawnEngineer("A-5");
      await world.pass();
      world.clock.advance(20 * MIN);
      await world.pass();
      expect(world.life.store.getSession(id)?.status).toBe("running");
      expect(stops(world.life.store, id)).toEqual([]);
    } finally {
      await world.close();
    }
  }, 60000);

  test("an idle stop leaves the card In Progress, and a later tick moves nothing", async () => {
    const { openTickWorld, stops } = await replay();
    const world = await openTickWorld({ watchdog: { idle_minutes: 1 } });
    try {
      const { id } = await world.spawnEngineer("A-3");
      await world.pass();
      world.clock.advance(2 * MIN);
      await world.pass();
      expect(world.life.store.getSession(id)?.status).toBe("running");
      // The Engineer reads its inbox and goes on ignoring the nudge.
      world.life.store.ackMessages(
        world.life.store.pendingMessages([`eng:A-3`]).map((m) => m.id),
        [`eng:A-3`],
      );
      world.clock.advance(6 * MIN);
      await world.pass();
      expect(world.life.store.getSession(id)?.status).toBe("gone");
      expect(world.fake.cards.get("A-3")?.state.name).toBe("In Progress");
      await world.pass();
      expect(world.fake.cards.get("A-3")?.state.name).toBe("In Progress");
      expect(stops(world.life.store, id)).toEqual(["idle 1 minutes"]);
    } finally {
      await world.close();
    }
  }, 60000);
});
