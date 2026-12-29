/** A turn dated before the first price row of its model is priced by that first row. */
import { expect, test } from "bun:test";
import type { PriceRow } from "../../../src/core/config.ts";
import { tableRowFor } from "../../../src/metrics/prices.ts";

const row = (effective_from: string, input: number, model = "m"): PriceRow => ({
  provider: "anthropic",
  model,
  effective_from,
  input,
  cache_write: input,
  cache_read: input,
  output: input,
  source: "test",
});

test("a turn before the only row gets that row", () => {
  expect(tableRowFor([row("2026-12-26", 3)], "anthropic", "m", "2026-12-24")?.input).toBe(3);
});

test("a turn on or after a row keeps the row in force on its day", () => {
  const rows = [row("2026-12-27", 5), row("2026-12-26", 3)];
  expect(tableRowFor(rows, "anthropic", "m", "2026-12-27")?.input).toBe(5);
  expect(tableRowFor(rows, "anthropic", "m", "2026-12-26")?.input).toBe(3);
  expect(tableRowFor(rows, "anthropic", "m", "2026-12-20")?.input).toBe(3);
});

test("a model with no row has no price", () => {
  expect(tableRowFor([row("2026-12-26", 3)], "anthropic", "other", "2026-12-24")).toBeNull();
});

test("a vertex model before the first anthropic row takes that row", () => {
  expect(tableRowFor([row("2026-12-26", 3)], "vertex", "m", "2026-12-24")?.input).toBe(3);
});

test("a vertex turn before its own first row takes that row, not the anthropic one", () => {
  const rows = [row("2026-12-01", 3), { ...row("2026-12-26", 4), provider: "vertex" }];
  expect(tableRowFor(rows, "vertex", "m", "2026-12-24")?.input).toBe(4);
  expect(tableRowFor(rows, "vertex", "m", "2026-12-26")?.input).toBe(4);
});
