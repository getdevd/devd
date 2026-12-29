/** `devd metrics models`: per cost tier, cards run, review rounds, cards stepped up and cost. */
import { describe, expect, test } from "bun:test";
import { Config, type TierName } from "../../../src/core/config.ts";

/** Loaded inside the tests, so a base without the module fails by assertion. */
async function load() {
  const mod = await import("../../../src/metrics/models.ts").catch(() => null);
  expect(mod?.buildModelsReport).toBeDefined();
  if (mod === null) throw new Error("the models report is missing");
  return mod;
}

const card = (
  tier: TierName | null,
  rounds: number,
  escalations: number,
  cost_usd: number | null,
) => ({ tier, rounds, escalations, cost_usd });

describe("the models report", () => {
  const cards = [
    card("mid", 4, 0, 4),
    card("low", 2, 1, 0.5),
    card("low", 3, 0, 0.25),
    card("low", 1, 2, 1.25),
    card(null, 6, 0, 1),
  ];

  test("groups the cards by tier, cheapest first, unknown last", async () => {
    const { buildModelsReport } = await load();
    const rows = buildModelsReport(cards);
    expect(rows.map((r) => `${r.tier}/${r.cards}`)).toEqual(["low/3", "mid/1", "unknown/1"]);
    expect(rows[0]?.avg_rounds).toBe(2);
    expect(rows[0]?.stepped_up).toBe(2);
    expect(rows[0]?.cost_usd).toBe(2);
  });

  test("the table shows cards, review rounds, step-ups and cost per tier", async () => {
    const { buildModelsReport, renderModels } = await load();
    const text = renderModels(buildModelsReport(cards));
    expect(text.split("\n")[0]).toBe("tier     cards  avg rounds  stepped up  cost");
    expect(text).toContain("low      3      2.0         2           $2.00");
    expect(text).toContain("mid      1      4.0         0           $4.00");
  });

  test("a card with no price makes the tier cost unpriced", async () => {
    const { buildModelsReport, renderModels } = await load();
    expect(renderModels(buildModelsReport([card("low", 1, 0, null)]))).toContain("unpriced");
  });

  test("no cards prints a plain line", async () => {
    const { renderModels } = await load();
    expect(renderModels([])).toBe("no cards\n");
  });
});

describe("the tier of a card's first run", () => {
  test("comes from the stored pick, so a later change of the tier models moves no card", async () => {
    const mod = await import("../../../src/cli/metrics-models.ts").catch(() => null);
    expect(mod?.firstTier).toBeDefined();
    if (mod === null) throw new Error("the models command is missing");
    const config = Config.parse({
      claude_model: "m-new",
      tiers: { low: { claude: "m-low" }, mid: { claude: "m-new" }, high: { claude: "m-high" } },
    });
    const run = { session_id: "s1", launch_model: "m-old" };
    const picks = [{ data: { session: "s1", tier: "mid" } }];
    expect(mod.firstTier(config, run, picks)).toBe("mid");
    // A run from before tiers has no pick: its model decides, and an unknown model has no tier.
    expect(mod.firstTier(config, { session_id: "s2", launch_model: "m-low" }, picks)).toBe("low");
    expect(mod.firstTier(config, run, [])).toBeNull();
  });
});
