/** A seeded model routed to vertex is priced by the anthropic row; any other provider with no row is asked for. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { datedPricer, pricesPath, readPriceRows } from "../../../src/metrics/prices.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { stalePrices } from "../../../src/tick/stale-prices.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.UTC(2026, 11, 2, 12);
const FIRST = Date.UTC(2026, 11, 1, 9);
const SEEDED = "claude-sonnet-5-5";
const usage = {
  input_tokens: 1_000_000,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 1_000_000,
};
const never = async (): Promise<never> => {
  throw new Error("no such call");
};

async function rig(
  routes: Record<string, "anthropic" | "google" | "openai" | "vertex">,
  tool: string,
  model: string,
) {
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
    { id: "t1", model, tool, cli_version: "1", at: FIRST, usage },
  ]);
  const ctx = (): TickCtx => ({
    config: { usage: { routes } },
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

test("a seeded model routed to vertex is priced and raises no owner need", async () => {
  const { store, run, ctx } = await rig({ claude: "vertex" }, "claude", SEEDED);
  await run();
  expect(unmetOwnerNeeds(store)).toHaveLength(0);
  const config = ctx().config;
  const pricer = datedPricer(readPriceRows(ctx().env, config, { now: () => NOW }), config);
  const turn = {
    session_id: "s1",
    runtime: "claude",
    model: SEEDED,
    at: FIRST,
    input: 1_000_000,
    cache_read: 0,
    cache_write: 0,
    output: 1_000_000,
  };
  expect(pricer.price(turn)?.input).toBe(2);
  expect(pricer.price(turn)?.output).toBe(10);
  expect(pricer.price({ ...turn, model: "unknown-model" })).toBeNull();
});

test("the same model routed to openai stays unpriced and raises one owner need", async () => {
  const { store, run } = await rig({ codex: "openai" }, "codex", SEEDED);
  await run();
  const needs = unmetOwnerNeeds(store);
  expect(needs).toHaveLength(1);
  expect(needs[0]?.what).toContain(`${SEEDED} (openai)`);
});

test("a vertex model the seed does not hold raises one owner need", async () => {
  const { store, run } = await rig({ claude: "vertex" }, "claude", "no-such-model");
  await run();
  expect(unmetOwnerNeeds(store)[0]?.what).toContain("no-such-model (vertex)");
});

test("a vertex model whose registry entry has no price takes the anthropic row and raises no need", async () => {
  const { store, ctx } = await rig({ claude: "vertex" }, "claude", SEEDED);
  const config: Config = {
    usage: { routes: { claude: "vertex" } },
    model_registry: [{ alias: "m", model: SEEDED, provider: "vertex" }],
  };
  await stalePrices({ ...ctx(), config }, "p");
  expect(unmetOwnerNeeds(store)).toHaveLength(0);
});

test("a vertex model whose registry entry has no price and no table row raises an owner need", async () => {
  const { store, ctx } = await rig({ claude: "vertex" }, "claude", "no-such-model");
  const config: Config = {
    usage: { routes: { claude: "vertex" } },
    model_registry: [{ alias: "m", model: "no-such-model", provider: "vertex" }],
  };
  await stalePrices({ ...ctx(), config }, "p");
  expect(unmetOwnerNeeds(store)).toHaveLength(1);
  expect(unmetOwnerNeeds(store)[0]?.what).toContain("no-such-model (vertex)");
});

test("a registry entry with no price takes the table row of its provider", async () => {
  const { store, ctx } = await rig({ codex: "openai" }, "codex", SEEDED);
  const config: Config = {
    usage: { routes: { codex: "openai" } },
    model_registry: [{ alias: "m", model: SEEDED, provider: "openai" }],
  };
  // The provider's own row, in the prices file that stalePrices reads.
  const path = pricesPath(ctx().env);
  mkdirSync(dirname(path), { recursive: true });
  const row = {
    provider: "openai",
    model: SEEDED,
    effective_from: "2026-01-01",
    input: 1,
    cache_write: 0,
    cache_read: 0,
    output: 1,
    source: "test",
  };
  writeFileSync(path, `{"rows":[\n${JSON.stringify(row)}\n]}\n`);
  const turn = {
    session_id: "s1",
    runtime: "codex",
    model: SEEDED,
    at: FIRST,
    input: 1,
    cache_read: 0,
    cache_write: 0,
    output: 1,
  };
  expect(
    datedPricer(readPriceRows(ctx().env, config, { now: () => NOW }), config).price(turn),
  ).toMatchObject({ provider: "openai", input: 1, output: 1 });
  await stalePrices({ ...ctx(), config }, "p");
  expect(unmetOwnerNeeds(store)).toHaveLength(0);
});
