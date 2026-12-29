import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";

/**
 * Stores the plan a standalone install reads its Engineer count from. With the fake probe
 * (8 cores, 32 GiB) a `max_20x` plan gives 4 Engineers, the number the fixtures were written for.
 */
export function seedPlan(home: string, plan = "max_20x"): void {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(`cannot open the store: ${opened.error.kind}`);
  try {
    opened.value.appendEvent("machine.plan", { plan, read_at: clock.now() });
  } finally {
    opened.value.close();
  }
}
