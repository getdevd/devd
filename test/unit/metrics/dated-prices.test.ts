/** The dated price table: a turn is priced by the row in force on its UTC date and its derived provider. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sessionCostInput } from "../../../src/cli/metrics.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Config, type PriceRow, SEED_PRICES } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { buildCost, type CostSession, costLines } from "../../../src/metrics/cost.ts";
import {
  datedPricer,
  loadPriceRows,
  pricesPath,
  readPriceRows,
} from "../../../src/metrics/prices.ts";
import type { TurnUsage } from "../../../src/metrics/usage-source.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 86_400_000;
const D1 = Date.UTC(2026, 5, 1, 12);
const MILLION = 1_000_000;
const row = (over: Partial<PriceRow>): PriceRow => ({
  provider: "anthropic",
  model: "m",
  effective_from: "2026-06-01",
  input: 1,
  cache_write: 1,
  cache_read: 1,
  output: 1,
  source: "test",
  ...over,
});
const turn = (over: Partial<TurnUsage>): TurnUsage => ({
  runtime: "claude",
  model: "m",
  at: D1,
  input: MILLION,
  cache_read: 0,
  cache_write: 0,
  output: 0,
  ...over,
});
const session: CostSession = {
  session_id: "s",
  name: "eng:C-1",
  role: "engineer",
  card_id: "C-1",
  runtime: "remote",
  started_at: 0,
};
const costOf = (turns: TurnUsage[], rows: PriceRow[], config: Config = {}) =>
  buildCost([{ session, turns }], [], datedPricer(rows, config), [], 0, Number.MAX_SAFE_INTEGER);

test("a turn is priced by the row in force on its date, and one dated on effective_from by the new row", () => {
  const rows = [row({ input: 1 }), row({ effective_from: "2026-06-10", input: 5 })];
  const turns = [
    turn({ at: D1 }),
    turn({ at: Date.UTC(2026, 5, 9, 23, 59) }),
    turn({ at: Date.UTC(2026, 5, 10, 0, 0) }),
    turn({ at: D1 + 30 * DAY }),
  ];
  const cost = costOf(turns, rows);
  expect(cost.total.cost_usd).toBe(1 + 1 + 5 + 5);
  expect(cost.unpriced_models).toEqual([]);
});

test("a turn with no row is unpriced and listed by provider and model, with the models to add", () => {
  const turns = [
    turn({ runtime: "codex", model: "gpt-x", input: 10, output: 5 }),
    turn({ runtime: "codex", model: "gpt-x", input: 1 }),
    turn({ model: "no-row" }),
  ];
  const cost = costOf(turns, [row({})]);
  expect(cost.unpriced_models).toEqual([
    { provider: "anthropic", model: "no-row", turns: 1, tokens: MILLION },
    { provider: "openai", model: "gpt-x", turns: 2, tokens: 16 },
  ]);
  const text = costLines(cost).join("\n");
  expect(text).toContain("cost unpriced model openai/gpt-x: 2 turns  16 tokens");
  expect(text).toContain(
    "cost add prices for: anthropic/no-row, openai/gpt-x (run devd prices update)",
  );
  expect(cost.total.cost_usd).toBeNull();
});

test("the seed prices the four Claude models and no more, and a Codex turn is unpriced", () => {
  expect([...new Set(SEED_PRICES.map((r) => r.model))].sort()).toEqual([
    "claude-haiku-4-5-20251001",
    "claude-haiku-5-5",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
  ]);
  for (const r of SEED_PRICES) {
    expect(r.source).not.toBe("");
    expect(r.effective_from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const priced = costOf([turn({ model: r.model, at: Date.UTC(2026, 11, 1) })], [...SEED_PRICES]);
    expect(priced.total.cost_usd).toBeGreaterThan(0);
  }
  const codex = costOf([turn({ runtime: "codex", model: "gpt-5" })], [...SEED_PRICES]);
  expect(codex.unpriced_models).toEqual([
    { provider: "openai", model: "gpt-5", turns: 1, tokens: MILLION },
  ]);
});

test("the same model under two providers prices by the provider derived from tool and route", () => {
  const rows = [row({ input: 1 }), row({ provider: "vertex", input: 7 })];
  const turns = [turn({ runtime: "claude" })];
  expect(costOf(turns, rows).total.cost_usd).toBe(1);
  const routed: Config = { usage: { routes: { claude: "vertex" } } };
  expect(costOf(turns, rows, routed).total.cost_usd).toBe(7);
  expect(costOf([turn({ runtime: "vertex" })], rows).total.cost_usd).toBe(7);
});

test("a migrated override keeps the date of its first load", async () => {
  const home = tempDir();
  const env = { HOME: home };
  const own = { input: 9, cache_read: 0, cache_write: 0, output: 0 };
  const day1 = new FakeClock(Date.UTC(2026, 5, 1, 8));
  await loadPriceRows(env, { usage: { prices: { claude: { "own-model": own } } } }, day1);
  const first = readFileSync(pricesPath(env), "utf8");
  expect(JSON.parse(first).rows[0].effective_from).toBe("2026-06-01");
  const edited: Config = { usage: { prices: { claude: { "own-model": { ...own, input: 3 } } } } };
  const day4 = new FakeClock(Date.UTC(2026, 5, 4, 8));
  const rows = await loadPriceRows(env, edited, day4);
  expect(readFileSync(pricesPath(env), "utf8")).toBe(first);
  expect(rows.filter((r) => r.model === "own-model").map((r) => r.effective_from)).toEqual([
    "2026-06-01",
  ]);
});

test("stored turn rows of tool claude price by anthropic, or by vertex when usage.routes says so", () => {
  const dir = tempDir();
  const clock = new FakeClock(D1);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(
    {
      session_id: "s",
      name: "eng:C-1",
      role: "engineer",
      card_id: "C-1",
      project: null,
      machine: "w1",
      runtime: "remote",
      handle: "s",
      cwd: "/x",
      status: "running",
      started_at: 0,
    },
    { at: D1 },
  );
  store.recordSegmentMessages("s", [
    {
      id: "m1",
      model: "m",
      tool: "claude",
      cli_version: "1",
      at: D1,
      usage: {
        input_tokens: MILLION,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 0,
      },
    },
  ]);
  const input = sessionCostInput(
    {
      ...session,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    },
    store.sessionTurns("s"),
  );
  store.close();
  const rows = [row({ input: 1 }), row({ provider: "vertex", input: 7 })];
  const price = (config: Config) =>
    buildCost([input], [], datedPricer(rows, config), [], 0, Number.MAX_SAFE_INTEGER).total
      .cost_usd;
  expect(price({})).toBe(1);
  expect(price({ usage: { routes: { claude: "vertex" } } })).toBe(7);
});

test("a read of the rows writes nothing, and still counts an unmigrated override", () => {
  const home = tempDir();
  const env = { HOME: home };
  const own = { input: 9, cache_read: 0, cache_write: 0, output: 0 };
  const rows = readPriceRows(
    env,
    { usage: { prices: { claude: { "own-model": own } } } },
    new FakeClock(D1),
  );
  expect(rows.some((r) => r.model === "own-model" && r.effective_from === "2026-06-01")).toBe(true);
  expect(existsSync(pricesPath(env))).toBe(false);
  expect(existsSync(`${pricesPath(env)}.lock`)).toBe(false);
});
