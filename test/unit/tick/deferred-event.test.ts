import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { TICK_READS_PER_PASS, TickCalls } from "../../../src/tick/calls.ts";
import { newTally, recordError, type TickCtx } from "../../../src/tick/pass.ts";
import { MemoryTracker } from "../../../src/trackers/memory.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

function world() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const ctx: Pick<TickCtx, "failed" | "tally" | "store"> = {
    store,
    tally: newTally(),
    failed: false,
  };
  return { clock, store, ctx };
}

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
};

/** A memory tracker whose card read answers at once, or fails with `error`. */
class ReadTracker extends MemoryTracker {
  readonly error: Error | undefined;
  constructor(error?: Error) {
    super([]);
    this.error = error;
  }
  override card(id: LinearId): ReturnType<MemoryTracker["card"]> {
    if (this.error !== undefined) return Promise.reject(this.error);
    return super.card(id);
  }
}

const factoryOf =
  (error?: Error): TrackerFactory =>
  () =>
    new ReadTracker(error);

/** Reads `count` cards through the bounded tracker of one pass and records each throw. */
async function readCards(
  w: ReturnType<typeof world>,
  calls: TickCalls,
  factory: TrackerFactory,
  count: number,
) {
  const tracker = calls.tracker(factory)("c", connection, "key");
  calls.lane = "rows";
  for (let i = 0; i < count; i++) {
    try {
      await tracker.card(LinearId.parse(`A-${i}`));
    } catch (e) {
      recordError(w.ctx, "p", null, "row", e);
    }
  }
}

test("reads past the pass quota write tick.read-deferred and no tick.error", async () => {
  const w = world();
  const calls = new TickCalls(w.clock);
  await readCards(w, calls, factoryOf(), TICK_READS_PER_PASS + 11);
  const rows = w.store.eventsOfKind("tick.read-deferred");
  expect(rows.length).toBe(11);
  expect(rows[0]?.data.lane).toBe("rows");
  expect(String(rows[0]?.data.label)).toContain(`already started ${TICK_READS_PER_PASS} reads`);
  expect(w.store.eventsOfKind("tick.error").length).toBe(0);
  expect(w.ctx.tally.errors).toBe(0);
  expect(w.ctx.failed).toBe(false);
});

test("a real error in the same pass still writes tick.error and counts toward the limit", async () => {
  const w = world();
  const calls = new TickCalls(w.clock);
  await readCards(w, calls, factoryOf(), TICK_READS_PER_PASS + 1);
  await readCards(w, new TickCalls(w.clock), factoryOf(new Error("tracker said 500")), 1);
  expect(w.store.eventsOfKind("tick.read-deferred").length).toBe(1);
  expect(w.store.eventsOfKind("tick.error").length).toBe(1);
  expect(w.ctx.failed).toBe(true);
});
