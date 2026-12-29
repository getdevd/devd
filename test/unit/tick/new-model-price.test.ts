/** A model with no price row raises one owner need, stays unpriced, and is priced after the answer. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Config, type PriceRow, SEED_PRICES } from "../../../src/core/config.ts";
import { closeOwnerNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { buildCost } from "../../../src/metrics/cost.ts";
import { datedPricer } from "../../../src/metrics/prices.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { stalePrices } from "../../../src/tick/stale-prices.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.UTC(2026, 11, 2, 12);
const FIRST = Date.UTC(2026, 11, 1, 9);
const MODEL = "brand-new-model";
const usage = {
  input_tokens: 1000,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 1000,
};
const never = async (): Promise<never> => {
  throw new Error("no such call");
};

async function rig() {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(
    {
      session_id: "s1",
      name: "eng:C-1",
      role: "engineer",
      card_id: "C-1",
      project: null,
      machine: "w1",
      runtime: "remote",
      handle: "s1",
      cwd: "/x",
      status: "running",
      started_at: FIRST,
    },
    { at: FIRST },
  );
  store.recordSegmentMessages("s1", [
    { id: "t1", model: MODEL, tool: "claude", cli_version: "1", at: FIRST, usage },
  ]);
  const ctx = (): TickCtx => ({
    config: {},
    env: { HOME: dir, DEVD_HOME: join(dir, ".devd") },
    tracker: fakeFactory({}).factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  return { store, ctx, run: () => stalePrices(ctx(), "p") };
}

test("a model with no row adds one need that asks where the price is and the four rates", async () => {
  const { store, run } = await rig();
  await run();
  const needs = unmetOwnerNeeds(store);
  expect(needs).toHaveLength(1);
  expect(needs[0]?.card).toBe("devd-prices");
  const what = needs[0]?.what ?? "";
  for (const word of [MODEL, "where", "price", "input", "cache write", "cache read", "output"])
    expect(what).toContain(word);
  expect(what).toContain("devd prices update --file <path>");
});

test("a second pass adds no second need, also after the need is closed", async () => {
  const { store, run } = await rig();
  await run();
  await run();
  const [need] = unmetOwnerNeeds(store);
  expect(unmetOwnerNeeds(store)).toHaveLength(1);
  closeOwnerNeed(store, need?.id ?? -1, "em", "answered");
  await run();
  expect(unmetOwnerNeeds(store)).toHaveLength(0);
  expect(store.eventsOfKind("owner_need.added")).toHaveLength(1);
});

test("until a row exists the model is listed unpriced and the total omits it, then a row prices it", async () => {
  const { run } = await rig();
  await run();
  const turn = {
    runtime: "claude",
    model: MODEL,
    at: FIRST,
    input: 1_000_000,
    cache_read: 0,
    cache_write: 0,
    output: 1_000_000,
  };
  const session = {
    session_id: "s1",
    name: "eng:C-1",
    role: "engineer",
    card_id: "C-1",
    runtime: "claude",
    started_at: FIRST,
  };
  const report = (rows: readonly PriceRow[]) =>
    buildCost([{ session, turns: [turn] }], [], datedPricer(rows, {}), [], FIRST - 1, NOW);
  const before = report(SEED_PRICES);
  expect(before.unpriced_models.map((m) => m.model)).toEqual([MODEL]);
  expect(before.total.cost_usd).toBeNull();
  const answer: PriceRow = {
    provider: "anthropic",
    model: MODEL,
    effective_from: "2026-12-01",
    input: 3,
    cache_write: 4,
    cache_read: 0.5,
    output: 7,
    source: "owner answer",
  };
  expect(datedPricer([...SEED_PRICES, answer], {}).price(turn)).toEqual(answer);
  const after = report([...SEED_PRICES, answer]);
  expect(after.unpriced_models).toEqual([]);
  expect(after.total.cost_usd).toBe(10);
});

test("a registry entry with no price and no table row still asks, and one with a price does not", async () => {
  const mod = await import("../../../src/metrics/new-model.ts").catch(() => null);
  expect(mod?.newModels).toBeDefined();
  const first = [{ tool: "claude", model: MODEL, at: FIRST }];
  const entry = { alias: "x", model: MODEL, provider: "anthropic" };
  const noPrice: Config = { model_registry: [entry] };
  const unpriced = mod?.newModels(first, SEED_PRICES, noPrice);
  expect(unpriced?.map((m) => m.model)).toEqual([MODEL]);
  const price = { input: 1, cache_write: 1, cache_read: 1, output: 1 };
  const withPrice: Config = { model_registry: [{ ...entry, price }] };
  const priced = mod?.newModels(first, SEED_PRICES, withPrice);
  expect(priced).toEqual([]);
});

test("the same model label under two providers is keyed separately", async () => {
  const mod = await import("../../../src/metrics/new-model.ts").catch(() => null);
  expect(mod?.newModels).toBeDefined();
  const label = "claude-sonnet-5-5";
  const first = [
    { tool: "claude", model: label, at: FIRST },
    { tool: "codex", model: label, at: FIRST },
  ];
  const found = mod?.newModels(first, SEED_PRICES, {}) ?? [];
  expect(found.map((m) => `${m.provider}/${m.model}`)).toEqual([`openai/${label}`]);
});
