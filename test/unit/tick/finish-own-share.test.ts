import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { listCards } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const COMMIT = "a".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

async function rig() {
  const mod = await import("../../../src/tick/rules.ts");
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  fake.put("A-1", "In Review");
  store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  store.recordLanding(CardId.parse("A-1"), COMMIT);
  store.recordPmvVerdict(
    {
      card_id: CardId.parse("A-1"),
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  writeFileSync(join(dir, "linear.key"), "key\n");
  const config: Config = {
    linear: { key_file: join(dir, "linear.key") },
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const calls = new TickCalls(clock);
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config,
    env: { K: "k", HOME: dir },
    tracker: calls.tracker(factory),
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
    calls,
  };
  const maintain = async () => {
    const carry = { flags: [], rows: [], listOnce: listCards, forgetList: () => {} };
    // The own-share steps run first in a pass, then the shared maintenance.
    await mod.produceOwnShares("p", ctx, carry);
    await mod.produceMaintenance("p", ctx, carry);
  };
  const skips = () => store.eventsOfKind("tick.step-skipped").map((e) => e.data);
  /** Ends the budget of the earlier steps, but not the pass. */
  const endBudget = () => {
    calls.holdBack(60_000);
    clock.advance(46_000);
    expect(calls.ended()).toBe(true);
    expect(calls.expired()).toBe(false);
  };
  return { store, fake, calls, maintain, skips, endBudget };
}

describe("the finish step has its own share of the pass", () => {
  test("with the budget ended, a landed card with a PASS verdict is finished and moved to Done", async () => {
    const w = await rig();
    w.endBudget();
    await w.maintain();
    expect(w.store.eventsOfKind("card.finished")).toHaveLength(1);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Done");
  });

  test("a step without its own share writes one skip event per pass, and none with a live budget", async () => {
    const w = await rig();
    w.endBudget();
    await w.maintain();
    await w.maintain();
    const mine = w.skips().filter((d) => d.step === "wakeReadyLow");
    expect(mine).toEqual([{ project: "p", step: "wakeReadyLow", reason: "budget-ended" }]);
    const live = await rig();
    await live.maintain();
    expect(live.skips()).toEqual([]);
  });
});
