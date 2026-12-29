/** The `tick.card-reads` event splits the reads of an own share from the reads under the cap. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls, tickLimits } from "../../../src/tick/calls.ts";
import { ChangedCards } from "../../../src/tick/changed-cards.ts";
import { MemoryTracker } from "../../../src/trackers/memory.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "TEAM",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
};

async function pass(cap: number, plan: { main: number; own: number[] }) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new MemoryTracker([{ id: "s-todo", name: "Todo", type: "unstarted" }]);
  tracker.clock = clock;
  const total = plan.main + plan.own.reduce((a, b) => a + b, 0);
  for (let i = 1; i <= total; i++) tracker.put(`A-${i}`, "Todo", `card ${i}`, `text ${i}`);
  const limits = { ...tickLimits({}), readsPerPass: cap };
  const calls = new TickCalls(clock, { limits });
  calls.cardCache = new ChangedCards(store, clock, clock.now());
  const factory: TrackerFactory = () => tracker;
  const t = calls.tracker(factory)("c", connection, "key");
  let next = 1;
  const readN = async (n: number) => {
    for (let i = 0; i < n; i++) expect((await t.card(LinearId.parse(`A-${next++}`))).ok).toBe(true);
  };
  await readN(plan.main);
  for (const n of plan.own) await calls.withOwnShare(60_000, n, () => readN(n));
  calls.cardCache.report(store);
  const events = store.eventsOfKind("tick.card-reads");
  expect(events.length).toBe(1);
  return events[0]?.data;
}

test("C1: reads of the groom and retro shares are counted apart from the cap reads", async () => {
  const data = await pass(50, { main: 50, own: [15, 12] });
  expect(data).toMatchObject({ read: 77, own_share_reads: 27, cap_reads: 50 });
});

test("C2: a pass with no own share has no own-share reads", async () => {
  const data = await pass(50, { main: 10, own: [] });
  expect(data).toMatchObject({ read: 10, own_share_reads: 0, cap_reads: 10 });
});
