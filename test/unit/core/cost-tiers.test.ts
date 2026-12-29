/** Cost tiers in config: the model of a tier per provider, and rules that suggest a tier. */
import { describe, expect, test } from "bun:test";
import { Config } from "../../../src/core/config.ts";
import type { CardShape } from "../../../src/core/tiers.ts";

/** Loaded inside the tests, so a base without the module fails by assertion. */
async function tiers() {
  const mod = await import("../../../src/core/tiers.ts").catch(() => null);
  expect(mod?.tierModel).toBeDefined();
  if (mod === null) throw new Error("the tiers module is missing");
  return mod;
}

const BASE = {
  claude_model: "claude-sonnet-5-5",
  tiers: {
    low: { anthropic: "claude-haiku-5-5", openrouter: "vendor/small" },
    mid: { anthropic: "claude-sonnet-5-5", openrouter: "vendor/medium" },
    high: { anthropic: "claude-opus-5-5", openrouter: "vendor/large" },
  },
};

const withTiers = (extra: object = {}) => Config.parse({ ...BASE, max_tier: "high", ...extra });
const shape = (over: Partial<CardShape>): CardShape => ({
  type: "feature",
  sourceFiles: 3,
  folders: 2,
  changedLines: null,
  paths: ["src/x.ts"],
  liveCriterion: false,
  ...over,
});

describe("tiers", () => {
  test("a tier resolves to the model of the chosen provider", async () => {
    const { tierModel } = await tiers();
    const config = withTiers();
    const pick = (tier: "low" | "mid" | "high", provider: string) => {
      const r = tierModel(config, tier, provider);
      return r.ok ? r.value : r.error;
    };
    expect(pick("mid", "anthropic")).toBe("claude-sonnet-5-5");
    expect(pick("mid", "openrouter")).toBe("vendor/medium");
    expect(pick("low", "openrouter")).toBe("vendor/small");
  });

  test("a model that is in no tier is refused", async () => {
    const { tierOfModel } = await tiers();
    const config = withTiers();
    expect(tierOfModel(config, "vendor/large")).toEqual({ ok: true, value: "high" });
    const r = tierOfModel(config, "claude-haiku-4-5-20251001");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("in no tier");
  });

  test("the price table sets the tier order", () => {
    const swapped = Config.safeParse({
      ...BASE,
      tiers: {
        ...BASE.tiers,
        low: { anthropic: "claude-opus-5-5" },
        mid: { anthropic: "claude-haiku-5-5" },
        high: { anthropic: "claude-sonnet-5-5" },
      },
    });
    expect(swapped.success).toBe(false);
  });

  test("a tier above max_tier is refused with a message that names the ceiling; the default ceiling is mid", async () => {
    const { tierModel, tierCeiling } = await tiers();
    const config = Config.parse(BASE);
    expect(tierCeiling(config)).toBe("mid");
    const r = tierModel(config, "high", "anthropic");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("max_tier mid");
  });
});

describe("tier rules", () => {
  const rules = [
    { when: { source_files: { max: 5 } }, tier: "low" },
    { when: { folders: { max: 5 } }, tier: "high" },
  ];

  test("the first matching rule wins, and the order changes the result", async () => {
    const { suggestTier } = await tiers();
    const s = shape({ sourceFiles: 2, folders: 2 });
    expect(suggestTier(withTiers({ tier_rules: rules }), s)).toBe("low");
    expect(suggestTier(withTiers({ tier_rules: [...rules].reverse() }), s)).toBe("high");
  });

  test("a card that matches no rule gets the default tier", async () => {
    const { suggestTier } = await tiers();
    const s = shape({ sourceFiles: 9, folders: 9 });
    expect(suggestTier(withTiers({ tier_rules: rules }), s)).toBe("mid");
    expect(suggestTier(withTiers({ tier_rules: rules, default_tier: "low" }), s)).toBe("low");
  });

  test("the default rules: 1 file and 40 lines is low, 6 folders is mid", async () => {
    const { suggestTier } = await tiers();
    const config = withTiers();
    expect(suggestTier(config, shape({ sourceFiles: 1, folders: 1, changedLines: 40 }))).toBe(
      "low",
    );
    expect(suggestTier(config, shape({ sourceFiles: 6, folders: 6 }))).toBe("mid");
  });

  test("a suggestion never goes above the ceiling", async () => {
    const { suggestTier } = await tiers();
    const config = Config.parse({ ...BASE, tier_rules: [{ tier: "high" }] });
    expect(suggestTier(config, shape({}))).toBe("mid");
  });

  test("a rule reads the card text: type, path globs and a live criterion", async () => {
    const { cardShapeOf, suggestTier } = await tiers();
    const text = [
      "## Acceptance criteria",
      "",
      "C1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: it runs",
      "",
      "## Files",
      "",
      "src/tick/a.ts, src/tick/b.ts, src/core/c.ts, test/unit/x.test.ts",
    ].join("\n");
    const s = cardShapeOf("Add a thing", text);
    expect(s).toMatchObject({ sourceFiles: 3, folders: 2, liveCriterion: true });
    const config = withTiers({
      tier_rules: [{ when: { paths: ["src/core/*"], live_criterion: true }, tier: "high" }],
    });
    expect(suggestTier(config, s)).toBe("high");
  });

  test("changed lines on both sides of a configured boundary; unknown lines pass a max only", async () => {
    const { suggestTier } = await tiers();
    const config = withTiers({
      tier_rules: [{ when: { changed_lines: { max: 100 } }, tier: "low" }],
    });
    expect(suggestTier(config, shape({ changedLines: 100 }))).toBe("low");
    expect(suggestTier(config, shape({ changedLines: 101 }))).toBe("mid");
    expect(suggestTier(config, shape({ changedLines: null }))).toBe("low");
    const floor = withTiers({
      tier_rules: [{ when: { changed_lines: { min: 300 } }, tier: "high" }],
    });
    expect(suggestTier(floor, shape({ changedLines: 300 }))).toBe("high");
    expect(suggestTier(floor, shape({ changedLines: 299 }))).toBe("mid");
    expect(suggestTier(floor, shape({ changedLines: null }))).toBe("mid");
  });
});
