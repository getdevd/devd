/**
 * The idle chain through the real tick pass: a real tmux Engineer in a real git repo, a temporary
 * HOME and the fake clock of `no-progress-run.ts`. The Engineer idles, gets one nudge, is stopped
 * after the nudge window, and its card stays In Progress, also 31 minutes later. No model call.
 */
import { expect, test } from "bun:test";

const MIN = 60_000;

test("nudge, then stop, and the card stays In Progress", async () => {
  const mod = await import("../../helpers/no-progress-run.ts");
  const world = await mod.openTickWorld({ watchdog: { idle_minutes: 1 } });
  try {
    const { store } = world.life;
    const { id } = await world.spawnEngineer("A-7");
    await world.pass();
    world.clock.advance(2 * MIN);
    await world.pass();
    const nudged = store.eventsOfKind("tick.idle-nudged");
    expect(nudged).toHaveLength(1);
    expect(store.getSession(id)?.status).toBe("running");
    expect(mod.stops(store, id)).toEqual([]);
    // The Engineer reads its inbox and goes on ignoring the nudge.
    store.ackMessages(
      store.pendingMessages(["eng:A-7"]).map((m) => m.id),
      ["eng:A-7"],
    );
    world.clock.advance(6 * MIN);
    await world.pass();
    expect(store.getSession(id)?.status).toBe("gone");
    expect(mod.stops(store, id)).toEqual(["idle 1 minutes"]);
    const stop = store.eventsOfKind("session.stop-reason").at(-1);
    expect(nudged[0]?.id).toBeLessThan(stop?.id ?? 0);
    expect(world.fake.cards.get("A-7")?.state.name).toBe("In Progress");
    world.clock.advance(31 * MIN);
    await world.pass();
    expect(world.fake.cards.get("A-7")?.state.name).toBe("In Progress");
    expect(store.eventsOfKind("tick.idle-nudged")).toHaveLength(1);
  } finally {
    await world.close();
  }
}, 60000);
