/** The price table: built-in Claude rows, each replaced by a config row of the same model. */
import { describe, expect, test } from "bun:test";
import { type Config, priceTable } from "../../../src/core/config.ts";

const prices = (p: NonNullable<NonNullable<Config["usage"]>["prices"]>): Config => ({
  usage: { prices: p },
});
const EMPTY: Config = {};

const SONNET = { input: 2, cache_read: 0.1, cache_write: 4, output: 10 };
const OPUS = { input: 4, cache_read: 0.2, cache_write: 8, output: 20 };
const HAIKU = { input: 1, cache_read: 0.1, cache_write: 2, output: 5 };
const BUILT_IN = {
  "claude-haiku-5-5": HAIKU,
  "claude-sonnet-5-5": SONNET,
  "claude-opus-5-5": OPUS,
  "claude-haiku-4-5-20251001": HAIKU,
};

describe("priceTable", () => {
  test("a config with no usage gets exactly the four built-in Claude rows", () => {
    expect(priceTable(EMPTY)).toEqual({ claude: BUILT_IN });
  });

  test("a config row replaces the built-in row of its model only", () => {
    const own = { input: 9, cache_read: 0, cache_write: 0, output: 0 };
    const t = priceTable(prices({ claude: { "claude-sonnet-5-5": own } }));
    expect(t.claude?.["claude-sonnet-5-5"]).toEqual(own);
    expect(t.claude?.["claude-opus-5-5"]).toEqual(OPUS);
  });

  test("a row for another Claude model keeps every built-in row", () => {
    const other = { input: 1, cache_read: 0, cache_write: 0, output: 1 };
    const t = priceTable(prices({ claude: { other } }));
    expect(t.claude).toEqual({ ...BUILT_IN, other });
  });

  test("a row for another runtime keeps the built-in Claude rows", () => {
    const row = { input: 1, cache_read: 0.1, cache_write: 1, output: 4 };
    const t = priceTable(prices({ codex: { "gpt-x": row } }));
    expect(t.claude).toEqual(BUILT_IN);
    expect(t.codex?.["gpt-x"]).toEqual(row);
  });

  test("a model with no row in either has no price", () => {
    expect(priceTable(EMPTY).claude?.other).toBeUndefined();
  });
});
