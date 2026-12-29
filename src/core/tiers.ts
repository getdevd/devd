import { type CardType, cardTypeOf, criterionTagsOf, touchListOf } from "./card-sections.ts";
import {
  type Config,
  type EngineerRuntime,
  type ModelRef,
  resolveModelRef,
  resolveModelRefOf,
  TIER_NAMES,
  type TierName,
  type TierRule,
  type TierWhen,
} from "./config.ts";
import { err, ok, type Result } from "./result.ts";

/** Config's `tiers`, `max_tier`, rules and default: the cost tiers a model choice goes through. */

const DEFAULT_CEILING: TierName = "mid";
const DEFAULT_TIER: TierName = "mid";

/**
 * The rules used when config sets none. Docs and config edits, and a card of up to 2 source
 * files in one folder and 100 changed lines, start low. Landed cards of that size needed 2.1 to
 * 2.2 review rounds; larger ones needed more. Anything else falls to the default tier.
 */
export const DEFAULT_TIER_RULES: readonly TierRule[] = [
  { when: { type: ["doc", "config"] }, tier: "low" },
  {
    when: { source_files: { max: 2 }, folders: { max: 1 }, changed_lines: { max: 100 } },
    tier: "low",
  },
];

/** What a rule can ask of a card. `changedLines` is null until the card has a diff. */
export type CardShape = {
  readonly type: CardType;
  readonly sourceFiles: number;
  readonly folders: number;
  readonly changedLines: number | null;
  readonly paths: readonly string[];
  readonly liveCriterion: boolean;
};

const NOT_SOURCE = /^test\/|^docs\/|^roles\/|\.(?:md|mdx|txt)$/;
const LIVE_TAGS: ReadonlySet<string> = new Set(["post-deploy", "e2e"]);

/** The shape of a card, from its text: the paths its `## Files` section names and its criteria tags. */
export function cardShapeOf(title: string, description: string): CardShape {
  const paths = touchListOf(description);
  const source = paths.filter((p) => !NOT_SOURCE.test(p));
  const folders = new Set(source.map((p) => p.slice(0, Math.max(0, p.lastIndexOf("/")))));
  return {
    type: cardTypeOf(title, description),
    sourceFiles: source.length,
    folders: folders.size,
    changedLines: null,
    paths,
    liveCriterion: criterionTagsOf(description).some((t) => LIVE_TAGS.has(t)),
  };
}

/** The highest tier a choice may use. */
export function tierCeiling(config: Config): TierName {
  return config.max_tier ?? DEFAULT_CEILING;
}

const rank = (t: TierName): number => TIER_NAMES.indexOf(t);

/** The lower of two tiers. */
function lower(a: TierName, b: TierName): TierName {
  return rank(a) <= rank(b) ? a : b;
}

function inSpan(
  span: { min?: number | undefined; max?: number | undefined } | undefined,
  n: number | null,
) {
  if (span === undefined) return true;
  if (n === null) return span.min === undefined;
  return (span.min === undefined || n >= span.min) && (span.max === undefined || n <= span.max);
}

function matches(when: TierWhen | undefined, shape: CardShape): boolean {
  if (when === undefined) return true;
  if (when.type !== undefined && !when.type.includes(shape.type)) return false;
  if (!inSpan(when.source_files, shape.sourceFiles)) return false;
  if (!inSpan(when.folders, shape.folders)) return false;
  if (!inSpan(when.changed_lines, shape.changedLines)) return false;
  if (when.live_criterion !== undefined && when.live_criterion !== shape.liveCriterion)
    return false;
  if (when.paths !== undefined) {
    const globs = when.paths.map((g) => new Bun.Glob(g));
    if (!shape.paths.some((p) => globs.some((g) => g.match(p)))) return false;
  }
  return true;
}

/** The tier the rules suggest for a card: the first rule that matches, else the default tier. Never above the ceiling. */
export function suggestTier(config: Config, shape: CardShape): TierName {
  const rules = config.tier_rules ?? DEFAULT_TIER_RULES;
  const hit = rules.find((r) => matches(r.when, shape));
  return lower(hit?.tier ?? config.default_tier ?? DEFAULT_TIER, tierCeiling(config));
}

/** The provider an Engineer's model comes from: the provider of its configured model. */
export function engineerProvider(config: Config): string | undefined {
  return resolveModelRefOf(config, "engineer")?.provider;
}

/** Refuses a tier above the ceiling, with a message that names the ceiling. */
export function tierAllowed(config: Config, tier: TierName): Result<TierName, string> {
  const ceiling = tierCeiling(config);
  return rank(tier) > rank(ceiling)
    ? err(`tier ${tier} is above max_tier ${ceiling}; the owner raises max_tier`)
    : ok(tier);
}

/** The model of a tier for a provider. Refuses a tier above the ceiling and a provider the tier does not name. */
export function tierModel(
  config: Config,
  tier: TierName,
  provider: string | undefined = engineerProvider(config),
): Result<string, string> {
  const ref = tierRef(config, tier, provider);
  return ref.ok ? ok(ref.value.model) : ref;
}

/** The registry model of a tier for a provider, with its runner. */
export function tierRef(
  config: Config,
  tier: TierName,
  provider: string | undefined = engineerProvider(config),
): Result<ModelRef, string> {
  const allowed = tierAllowed(config, tier);
  if (!allowed.ok || config.tiers === undefined)
    return allowed.ok
      ? err("config has no tiers; spawn without the flag to run the default model")
      : allowed;
  if (provider === undefined) return err("no provider: set claude_model");
  const value = config.tiers[tier][provider];
  if (value === undefined) return err(`tier ${tier} names no model for provider ${provider}`);
  return ok(resolveModelRef(config, `tiers.${tier}.${provider}`, value));
}

/** The tier and provider that hold a model. A model in no tier has an unknown tier and is refused. */
export function tierEntryOfModel(
  config: Config,
  model: string,
  on?: { readonly runner: EngineerRuntime; readonly provider?: string | undefined },
): Result<{ tier: TierName; ref: ModelRef }, string> {
  if (config.tiers === undefined) return err("config has no tiers");
  const found: { tier: TierName; ref: ModelRef }[] = [];
  for (const tier of TIER_NAMES)
    for (const [provider, value] of Object.entries(config.tiers[tier])) {
      const ref = resolveModelRef(config, `tiers.${tier}.${provider}`, value);
      // Two aliases may share one model name; the runner and provider say which one is meant.
      const same =
        on === undefined ||
        ((ref.runner ?? "claude") === on.runner &&
          (on.provider === undefined || ref.provider === on.provider));
      if (ref.model === model && same) found.push({ tier, ref });
    }
  const first = found[0];
  if (first === undefined) return err(`model ${model} is in no tier; its tier is unknown`);
  // A bare name under different providers has no one identity. The same provider repeating
  // it across tiers is the legacy case: the first tier holds it.
  const providers = [...new Set(found.map((f) => f.ref.provider))];
  if (on !== undefined && on.provider === undefined && providers.length > 1)
    return err(
      `model ${model} is held by providers ${providers.join(" and ")}; select it by its registry alias`,
    );
  return ok(first);
}

/** The tier that holds a model, for any provider. A model in no tier has an unknown tier and is refused. */
export function tierOfModel(config: Config, model: string): Result<TierName, string> {
  const entry = tierEntryOfModel(config, model);
  return entry.ok ? ok(entry.value.tier) : entry;
}

/** The tier one step above `tier`, or null when it is the ceiling. */
export function tierAbove(config: Config, tier: TierName): TierName | null {
  const next = TIER_NAMES[rank(tier) + 1];
  return next === undefined || rank(next) > rank(tierCeiling(config)) ? null : next;
}
