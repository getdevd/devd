import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { landedNoVerifier } from "../../../src/tick/landed-stuck.ts";
import { type FlagWritten, newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

/** Counts the card reads that reach the tracker. */
class Counting extends FakeTracker {
  asked: string[] = [];
  override card(...args: Parameters<FakeTracker["card"]>) {
    this.asked.push(args[0]);
    return super.card(...args);
  }
}

async function pass(states: Record<string, string>, cached: Record<string, string>, cacheAge = 0) {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const fake = new Counting(STATES);
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (const [card, state] of Object.entries(states)) {
    fake.put(card, state, card, "", { milestone: "M4", milestoneOrder: 4, projectId: "pid" });
    store.appendEvent("card.landed", { card, connection: "c", commit: "abc" });
  }
  for (const [card, name] of Object.entries(cached))
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(card),
      title: card,
      state_id: `id-${name}`,
      state_name: name,
      url: "u",
      refreshed_at: clock.now() - cacheAge,
    });
  clock.advance(31 * 60_000);
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config,
    env: { K: "k" },
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const flags: FlagWritten[] = [];
  await landedNoVerifier(ctx, "p", flags);
  return {
    asked: fake.asked,
    flagged: flags.map((f) => f.card),
    cachedState: (card: string) => store.trackerCardRow(card)?.state_name,
  };
}

test("a landed card the tracker lists costs no card read; only a cancel settles it", async () => {
  const r = await pass({ "A-1": "Done", "A-2": "Canceled" }, {});
  expect(r.asked).toEqual([]);
  // A person's cancel is taken as the card's stage; a Done that devd did not write is not.
  expect(r.flagged).toEqual(["A-1"]);
});

test("a landed card whose own stage is open is read and flagged at once", async () => {
  const r = await pass({ "A-4": "In Progress" }, { "A-4": "In Progress" });
  expect(r.asked).toEqual(["A-4"]);
  expect(r.flagged).toEqual(["A-4"]);
});

test("a landed card the cache shows In Review is read again, since that state can change", async () => {
  const r = await pass({ "A-3": "In Review" }, { "A-3": "In Review" });
  expect(r.asked).toEqual(["A-3"]);
  expect(r.flagged).toEqual([]);
});

test("a flagged card that closed gets its cached row updated, so the digest drops it", async () => {
  const r = await pass({ "A-7": "Done" }, { "A-7": "In Progress" });
  expect(r.asked).toEqual([]);
  expect(r.cachedState("A-7")).toBe("Done");
});
