import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Config } from "../../src/core/config.ts";
import { REPO_ROOT } from "../helpers/paths.ts";

const REGISTRY = [
  { alias: "fast", provider: "anthropic", model: "model-fast" },
  { alias: "deep", provider: "openrouter", model: "vendor/model-deep" },
  { alias: "cheap", provider: "vertex", model: "model-cheap" },
];

/** Loaded inside the tests, so a base without the registry fails by assertion. */
async function core() {
  const mod = await import("../../src/core/config.ts");
  expect(mod.resolveModelRef).toBeDefined();
  expect(mod.startModelRef).toBeDefined();
  return mod;
}

const RAW_READ = /\.(claude_model|step_up)\b|config\??\.review_model|\.tick\??\.triage\??\.model/;

/** Every .ts file under a directory. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

const parse = (raw: Record<string, unknown>) => Config.safeParse(raw);

describe("the registry is checked", () => {
  test("a valid registry is accepted", () => {
    const r = parse({ model_registry: REGISTRY });
    expect(r.success).toBe(true);
    expect(r.data?.model_registry?.length).toBe(3);
  });

  test("a repeated alias, an empty provider and an empty name are each refused", () => {
    const one = { alias: "a", provider: "p", model: "m" };
    expect(parse({ model_registry: [one, one] }).success).toBe(false);
    expect(parse({ model_registry: [{ ...one, provider: "" }] }).success).toBe(false);
    expect(parse({ model_registry: [{ ...one, model: "" }] }).success).toBe(false);
  });
});

describe("settings accept an alias", () => {
  const settings: Array<[string, Record<string, unknown>]> = [
    ["claude_model", { claude_model: "fast" }],
    ["models.<role>", { models: { tl: "fast", em: { default: "deep" } } }],
    ["models.engineer.<type>.<size>", { models: { engineer: { bug: { small: "cheap" } } } }],
    ["review_model", { review_model: "deep" }],
    ["tick.triage.model", { tick: { triage: { model: "cheap" } } }],
    ["models.step_up", { models: { step_up: ["cheap", "fast", "deep"] } }],
  ];

  test.each(settings)("%s takes an alias and refuses a name outside the registry", (_n, raw) => {
    expect(parse({ model_registry: REGISTRY, ...raw }).success).toBe(true);
    let n = 0;
    const bad = JSON.stringify(raw).replace(/"(fast|deep|cheap)"/g, () => `"nowhere${n++}"`);
    const r = parse({ model_registry: REGISTRY, ...JSON.parse(bad) });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toContain("not an alias of model_registry");
  });
});

describe("one function resolves names", () => {
  test("each reader returns the provider and name of its alias", async () => {
    const m = await core();
    const c = Config.parse({
      model_registry: REGISTRY,
      claude_model: "fast",
      models: {
        tl: "deep",
        engineer: { bug: { small: "cheap" } },
        step_up: ["cheap", "fast", "deep"],
      },
      review_model: "deep",
      tick: { triage: { model: "cheap" } },
    });
    const fast = { provider: "anthropic", model: "model-fast", warning: null };
    const deep = { provider: "openrouter", model: "vendor/model-deep", warning: null };
    const cheap = { provider: "vertex", model: "model-cheap", warning: null };
    expect(m.claudeModelRef(c)).toEqual(fast);
    expect(m.resolveModelRefOf(c, "tl")).toEqual(deep);
    expect(m.resolveModelRefOf(c, "em")).toEqual(fast);
    expect(m.startModelRef(c, "bug", "small")).toEqual(cheap);
    expect(m.startModelRef(c, "doc", "small")).toEqual(fast);
    expect(m.reviewModelRef(c)).toEqual(deep);
    expect(m.stepUpRefs(c)).toEqual([cheap, fast, deep]);
    expect(m.modelAbove(c, "model-cheap")).toBe("model-fast");
    expect(m.tickTriage(c)).toMatchObject({ provider: "vertex", model: "model-cheap" });
    expect(m.reviewersOf(c, "code")[0]?.model).toBe("vendor/model-deep");
    expect(m.modelSet(c).sort()).toEqual(["model-cheap", "model-fast", "vendor/model-deep"]);
    expect(m.modelWarnings(c)).toEqual([]);
  });

  test("a registry provider beats the triage provider; a raw name keeps it", async () => {
    const m = await core();
    const reg = [{ alias: "t", provider: "vertex", model: "model-t" }];
    const alias = Config.parse({
      model_registry: reg,
      tick: { triage: { provider: "claude", model: "t" } },
    });
    expect(m.tickTriage(alias)).toMatchObject({ provider: "vertex", model: "model-t" });
    const raw = Config.parse({ tick: { triage: { provider: "claude", model: "raw-t" } } });
    expect(m.tickTriage(raw)).toMatchObject({ provider: "claude", model: "raw-t" });
  });

  test("no other code reads a raw model name from config", () => {
    const hits = sourceFiles(join(REPO_ROOT, "src"))
      .filter((f) => !f.endsWith("src/core/config.ts"))
      .filter((f) => RAW_READ.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(REPO_ROOT.length + 1));
    // cli/config.ts lists the keys `devd config set` may write; cli/init.ts writes the default raw name.
    expect(hits.filter((h) => h !== "src/cli/config.ts" && h !== "src/cli/init.ts")).toEqual([]);
  });
});

describe("an old config still works", () => {
  test("a raw name resolves to the provider of its tool and a warning names the setting", async () => {
    const m = await core();
    const c = Config.parse({
      claude_model: "raw-a",
      review_tool: "codex",
      review_model: "raw-r",
      models: { tl: "raw-t" },
    });
    expect(m.claudeModelRef(c)).toMatchObject({ provider: "claude", model: "raw-a" });
    expect(m.claudeModelRef(c)?.warning).toContain("claude_model");
    expect(m.reviewModelRef(c)).toMatchObject({ provider: "codex", model: "raw-r" });
    expect(m.resolveModelRefOf(c, "tl")?.warning).toContain("models.tl");
    expect(m.modelWarnings(c).length).toBe(3);
  });
});

describe("a registry price wins", () => {
  const price = { input: 1, cache_read: 2, cache_write: 3, output: 4 };
  const at = Date.UTC(2026, 10, 1);
  const usage = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
  const turn = { ...usage, runtime: "claude", model: "claude-opus-5-5", at };

  test("the registry price beats the seed row; an alias with no price takes the seed row", async () => {
    const prices = await import("../../src/metrics/prices.ts");
    const { SEED_PRICES } = await import("../../src/core/config.ts");
    expect(prices.registryRow).toBeDefined();
    const seeded = SEED_PRICES.find(
      (r) => r.model === "claude-opus-5-5" && r.provider === "anthropic",
    );
    expect(seeded).toBeDefined();
    const priced = Config.parse({
      model_registry: [{ alias: "o", provider: "anthropic", model: "claude-opus-5-5", price }],
    });
    const row = prices.datedPricer([...SEED_PRICES], priced).price(turn);
    expect(row).toMatchObject(price);
    expect(row?.input).not.toBe(seeded?.input);
    const unpriced = Config.parse({
      model_registry: [{ alias: "x", provider: "openrouter", model: "vendor/none" }],
    });
    const none = prices.datedPricer([...SEED_PRICES], unpriced);
    const bare = Config.parse({
      model_registry: [{ alias: "o", provider: "anthropic", model: "claude-opus-5-5" }],
    });
    expect(prices.datedPricer([...SEED_PRICES], bare).price(turn)).toEqual(
      prices.datedPricer([...SEED_PRICES], Config.parse({})).price(turn),
    );
    expect(prices.datedPricer([...SEED_PRICES], Config.parse({})).price(turn)).not.toBeNull();
    expect(none.price({ ...usage, runtime: "openrouter", model: "vendor/none", at })).toBeNull();
  });
});

describe("the resolve path has no name test", () => {
  test("no comparison with claude, opus, sonnet or haiku between the resolver and the readers", () => {
    const text = readFileSync(join(REPO_ROOT, "src/core/config.ts"), "utf8");
    const from = text.indexOf("export function resolveModelRef(");
    const to = text.indexOf("/** The tools a spawn may add to an Engineer;");
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const path = text.slice(from, to);
    const NAME = "[^\"'`\\n]*(claude|opus|sonnet|haiku)";
    // A name literal on either side of a comparison, or inside a call or a regex that tests it.
    expect(path).not.toMatch(new RegExp(`(===|!==)\\s*["'\`]${NAME}`, "i"));
    expect(path).not.toMatch(new RegExp(`["'\`]${NAME}[^"'\`\\n]*["'\`]\\s*(===|!==)`, "i"));
    expect(path).not.toMatch(
      new RegExp(`(includes|startsWith|endsWith|indexOf|match|test)\\([^)\\n]*${NAME}`, "i"),
    );
    expect(path).not.toMatch(/\/[^/\n]*(opus|sonnet|haiku)[^/\n]*\//i);
  });
});
