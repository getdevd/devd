/**
 * The landed stop and the idle stop through the real tick pass: a real tmux Engineer in a real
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

describe("the landed stop and the idle stop through the real tick pass", () => {
  test("a landed Engineer with an active pane is stopped in one tick, its card not Done", async () => {
    const { openTickWorld, land, stops } = await replay();
    const world = await openTickWorld();
    try {
      const { id, tmux } = await world.spawnEngineer("A-1");
      await tmux("send-keys", "-t", `devd-${id}`, "echo still working", "Enter");
      land(world.life.store, "A-1");
      await world.pass();
      expect(world.life.store.getSession(id)?.status).toBe("gone");
      expect(stops(world.life.store, id)).toEqual(["card landed"]);
      expect(world.fake.cards.get("A-1")?.state.name).toBe("In Progress");
      // The process is gone, not only the row.
      expect((await tmux("has-session", "-t", `devd-${id}`)).exitCode).not.toBe(0);
    } finally {
      await world.close();
    }
  }, 60000);

  test("an idle Engineer is stopped after the limit and its card stays In Progress, not parked", async () => {
    const { openTickWorld, stops } = await replay();
    const world = await openTickWorld({ watchdog: { idle_minutes: 1 } });
    try {
      const { id, tmux } = await world.spawnEngineer("A-2");
      await world.pass();
      expect(world.life.store.getSession(id)?.status).toBe("running");
      world.clock.advance(2 * MIN);
      await world.pass();
      expect(world.life.store.getSession(id)?.status).toBe("running");
      // The Engineer reads its inbox and goes on ignoring the nudge.
      world.life.store.ackMessages(
        world.life.store.pendingMessages([`eng:A-2`]).map((m) => m.id),
        [`eng:A-2`],
      );
      world.clock.advance(6 * MIN);
      await world.pass();
      expect(world.life.store.getSession(id)?.status).toBe("gone");
      expect(stops(world.life.store, id)).toEqual(["idle 1 minutes"]);
      expect(world.fake.cards.get("A-2")?.state.name).toBe("In Progress");
      expect(world.life.store.eventsOfKind("card.parked")).toEqual([]);
      expect((await tmux("has-session", "-t", `devd-${id}`)).exitCode).not.toBe(0);
    } finally {
      await world.close();
    }
  }, 60000);
});
