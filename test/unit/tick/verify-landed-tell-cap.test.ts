/** The per-pass tell cap does not touch a config gap: it is a blocker, not a tell, never a tick.error. */
import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { TICK_TELLS_PER_PASS, TickCalls } from "../../../src/tick/calls.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

test("a config gap over the tell cap still opens its blocker, with no tell and no error", async () => {
  const w = world(C1, null);
  w.engineer();
  w.land(C1);
  const sent = w.ctx.tell;
  // One pass: its own calls, the tell wrapped as the real tick wraps it.
  const startPass = () => {
    const calls = new TickCalls(new FakeClock(0));
    Object.assign(w.ctx, {
      calls,
      tell: (argv: readonly string[]) =>
        calls.slow(
          "tell",
          "A-1",
          "tell",
          () => sent(argv, undefined, undefined, "verifier-stuck"),
          argv.join(),
        ),
    });
    return calls;
  };
  // The pass has already started its tells, so the next one is refused.
  const first = startPass();
  for (let i = 0; i < TICK_TELLS_PER_PASS; i++)
    await first.slow("tell", "B", "tell", async () => 0, `${i}`);
  await w.run();
  expect(w.errors().filter((e) => e.includes("tells"))).toHaveLength(0);
  expect(w.store.listBlockers()).toHaveLength(1);
  expect(w.told).toHaveLength(0);
  // A fresh pass opens no second blocker and sends nothing.
  startPass();
  await w.run();
  expect(w.store.listBlockers()).toHaveLength(1);
  expect(w.told).toHaveLength(0);
});
