/** A registry entry with no price takes the table row; an entry with a price still beats the table. */
import { expect, test } from "bun:test";
import { type Config, type PriceRow, SEED_PRICES } from "../../../src/core/config.ts";
import { buildCost } from "../../../src/metrics/cost.ts";
import { newModels } from "../../../src/metrics/new-model.ts";
import { datedPricer } from "../../../src/metrics/prices.ts";

const MODEL = "listed-model";
const T1 = Date.UTC(2026, 10, 15, 12);
const T2 = Date.UTC(2026, 11, 27, 12);
const row = (effective_from: string, input: number): PriceRow => ({
  provider: "anthropic",
  model: MODEL,
  effective_from,
  input,
  cache_write: 0,
  cache_read: 0,
  output: 0,
  source: "test",
});
const TABLE = [row("2026-11-01", 3), row("2026-12-26", 5)];
const entry = { alias: "x", model: MODEL, provider: "anthropic" };
const noPrice: Config = { model_registry: [entry] };
const turn = (at: number) => ({
  runtime: "claude",
  model: MODEL,
  at,
  input: 1_000_000,
  cache_read: 0,
  cache_write: 0,
  output: 0,
});

test("an entry with no price takes the table row in force on the date of the turn", () => {
  const pricer = datedPricer(TABLE, noPrice);
  expect(pricer.price(turn(T1))?.input).toBe(3);
  expect(pricer.price(turn(T2))?.input).toBe(5);
});

test("an entry with a price beats the table", () => {
  const price = { input: 9, cache_write: 0, cache_read: 0, output: 0 };
  const config: Config = { model_registry: [{ ...entry, price }] };
  expect(datedPricer(TABLE, config).price(turn(T2))?.input).toBe(9);
});

test("with no row in the table the turn has no cost and counts as unpriced", () => {
  const session = {
    session_id: "s1",
    name: "eng:C-1",
    role: "engineer",
    card_id: "C-1",
    runtime: "claude",
    started_at: T1,
  };
  const cost = (rows: readonly PriceRow[]) =>
    buildCost([{ session, turns: [turn(T2)] }], [], datedPricer(rows, noPrice), [], T1 - 1, T2 + 1);
  const none = cost(SEED_PRICES);
  expect(none.unpriced_models.map((m) => m.model)).toEqual([MODEL]);
  expect(none.total.cost_usd).toBeNull();
  expect(cost(TABLE).total.cost_usd).toBe(5);
});

test("the need for a price is raised once without a row, and not with one", () => {
  const first = [{ tool: "claude", model: MODEL, at: T2 }];
  const asked = newModels(first, SEED_PRICES, noPrice);
  expect(asked.map((m) => m.model)).toEqual([MODEL]);
  expect(newModels(first, TABLE, noPrice)).toEqual([]);
});
