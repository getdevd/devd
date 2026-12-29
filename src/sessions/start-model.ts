import { cardSizeOf, cardTypeOf } from "../core/card-sections.ts";
import {
  allowedLaunchModel,
  type Config,
  type EngineerRuntime,
  launchOfRef,
  type ModelRef,
  refAbove,
  resolveModelRefOf,
  runnerEscalationLimit,
  runnerRefusal,
  startModelRef,
  stepUpLengthOf,
  TIER_NAMES,
  type TierName,
} from "../core/config.ts";
import { activeHold } from "../core/provider-hold.ts";
import type { Store } from "../core/store.ts";
import {
  cardShapeOf,
  suggestTier,
  tierAbove,
  tierAllowed,
  tierEntryOfModel,
  tierRef,
} from "../core/tiers.ts";
import { codexConfigRefusal } from "./codex/launch.ts";
import type { EngineerLaunch } from "./runner.ts";
import { machineListsRunner, standaloneCodexHost } from "./spawn.ts";

/** The fewest steps up a card may make across its runs; a longer step-up list allows one step per model above the first. */
const MIN_ESCALATIONS = 2;

/** How an earlier run of a card ended. `done` and `live` never escalate. */
type RunEnd = "stop" | "block" | "failed-verify" | "done" | "live";

type RunStore = Pick<Store, "engineerRowsOf" | "eventsOfKind">;

/** What the choice reads to see a hold: the hold events, the clock and the card's class. */
type HoldStore = Pick<Store, "eachEventNewestFirst" | "appendEvent" | "now" | "getCard">;

type Run = ReturnType<RunStore["engineerRowsOf"]>[number];

/** The runner an earlier run used: Claude unless the row names another. */
const runnerOfRun = (run: Run): EngineerRuntime => run.launch_runner ?? "claude";

/**
 * How the run that started at `session` ended: by `devd stop`, by a block, by a failed verify
 * while it ran, or `done`. A run that has not ended is `live`.
 */
function runEnd(
  store: RunStore,
  card: string,
  session: { started_at: number; status: string; exit_reason: string | null },
  nextStart: number | null,
): RunEnd {
  if (session.status !== "gone") return "live";
  if (session.exit_reason === "stop") return "stop";
  if (session.exit_reason === "blocked") return "block";
  if (session.exit_reason === "done") return "done";
  const failed = store
    .eventsOfKind("verify.failed")
    .some(
      (e) =>
        e.data.card === card &&
        e.at >= session.started_at &&
        (nextStart === null || e.at < nextStart),
    );
  return failed ? "failed-verify" : "done";
}

/** The runs of a card on one runner that did not end well. */
function failedRuns(store: RunStore, card: string, runner: EngineerRuntime): number {
  const runs = store.engineerRowsOf(card);
  return runs.filter((r, i) => {
    if (runnerOfRun(r) !== runner) return false;
    const e = runEnd(store, card, r, runs[i + 1]?.started_at ?? null);
    return e !== "done" && e !== "live";
  }).length;
}

/** The steps up a card may make on a runner: the runner's own setting, else one per model above the first. */
function escalationLimit(config: Config, runner: EngineerRuntime, fallback: number): number {
  return runnerEscalationLimit(config, runner) ?? fallback;
}

/** Where the limit of a runner is set, for a refusal. */
const limitSetting = (runner: EngineerRuntime) => `engineer_runners.${runner}.max_escalations`;

/** The usual retry limit still applies when a policy fixes the model for every attempt. */
export function fixedModelRetryRefusal(
  config: Config,
  store: RunStore,
  card: string,
  runner: EngineerRuntime,
): string | null {
  const last = store.engineerRowsOf(card).at(-1);
  if (last === undefined || runnerOfRun(last) !== runner) return null;
  const end = runEnd(store, card, last, null);
  if (end === "done" || end === "live") return null;
  const choices = config.tiers === undefined ? stepUpLengthOf(config, runner) : TIER_NAMES.length;
  const max = escalationLimit(config, runner, Math.max(MIN_ESCALATIONS, choices - 1));
  return failedRuns(store, card, runner) <= max
    ? null
    : `refused escalation-cap: card ${card} exceeded its retry limit on runner ${runner} (${end}); the limit is ${limitSetting(runner)}; the TL may restart it with --override --reason "<text>"`;
}

/** The table's model for the card's type and size, else the configured default. */
function tabledRef(
  config: Config,
  store: Pick<Store, "latestCardText">,
  card: string,
): ModelRef | undefined {
  const text = store.latestCardText(card);
  return startModelRef(
    config,
    cardTypeOf(text?.title ?? "", text?.description ?? ""),
    cardSizeOf(text?.description ?? ""),
  );
}

/** The launch an earlier run had, for a step up that stays on its runner; none for the default runner. */
const launchOfRun = (run: Run): { launch?: EngineerLaunch } =>
  run.launch_runner === undefined || run.launch_provider === undefined
    ? {}
    : { launch: { runner: run.launch_runner, provider: run.launch_provider } };

const withLaunch = (ref: ModelRef | undefined): { launch?: EngineerLaunch } => {
  const launch = launchOfRef(ref);
  return launch === undefined ? {} : { launch };
};

/** The model of an override of the cap: the configured default, never the table's pick or a step up. */
function restartRef(config: Config, overrideCap: boolean): ModelRef | null {
  return overrideCap ? (resolveModelRefOf(config, "engineer") ?? null) : null;
}

/** A card past the cap goes to the TL, who may restart it on the default model with an override. */
function capRefusal(
  card: string,
  max: number,
  end: RunEnd,
  restart: ModelRef | null,
  runner: EngineerRuntime,
): StartChoice {
  // An override of the cap restarts on the default model, never one step up. Its runner and
  // provider come with it, so the failed run's launch cannot be attached to another model.
  if (restart !== null)
    return { ok: true, model: restart.model, escalation: null, ...withLaunch(restart) };
  return {
    ok: false,
    refusal: `refused escalation-cap: card ${card} moved up ${max} times on runner ${runner} and its run failed again (${end}); the limit is ${limitSetting(runner)}; the TL may restart it with --override --reason "<text>"`,
  };
}

export type StartChoice =
  | {
      readonly ok: true;
      readonly model: string;
      /** Set when the model runs on a runner other than the default Claude. */
      readonly launch?: EngineerLaunch;
      /** Set when this run is one step above the earlier run's model. */
      readonly escalation: {
        readonly from: string;
        readonly to: string;
        readonly reason: RunEnd;
      } | null;
      /** Set when config has tiers: the tier the run starts on and the tier the rules suggested. */
      readonly tier?: { readonly tier: TierName; readonly suggested: TierName };
    }
  | { readonly ok: false; readonly refusal: string };

/**
 * The launch model of a new run of an Engineer's card. `named` is the `--model` flag, which
 * wins over the table. After an earlier run ended by a stop, a block or a failed verify, the
 * model is one step above that run's model; after a run that ended `done` it is the table's
 * model. A card that moved up twice and failed again goes to the TL: nothing starts.
 */
export function chooseStartModel(
  config: Config,
  store: RunStore & Pick<Store, "latestCardText"> & HoldStore,
  card: string,
  named?: string,
  pick?: TierName,
  overrideCap = false,
  namedLaunch?: EngineerLaunch,
): StartChoice {
  if (config.tiers !== undefined)
    return chooseTiered(config, store, card, named, pick, overrideCap, namedLaunch);
  const ref = named === undefined ? tabledRef(config, store, card) : undefined;
  const base = named ?? ref?.model;
  if (base === undefined) return { ok: false, refusal: "no model: set claude_model" };
  const last = store.engineerRowsOf(card).at(-1);
  const end = last === undefined ? "done" : runEnd(store, card, last, null);
  if (last === undefined || end === "done" || end === "live" || named !== undefined)
    return { ok: true, model: base, escalation: null, ...withLaunch(ref) };
  const runner = runnerOfRun(last);
  const failed = failedRuns(store, card, runner);
  const maxEscalations = escalationLimit(
    config,
    runner,
    Math.max(MIN_ESCALATIONS, stepUpLengthOf(config, runner) - 1),
  );
  if (failed > maxEscalations)
    return capRefusal(card, maxEscalations, end, restartRef(config, overrideCap), runner);
  const kept = last.launch_model ?? base;
  const from = allowedLaunchModel(config, kept);
  // A model the config does not allow restarts on the default, not one step above it.
  if (from !== kept) {
    const dflt = resolveModelRefOf(config, "engineer");
    return {
      ok: true,
      model: from,
      escalation: null,
      ...(dflt?.model === from ? withLaunch(dflt) : {}),
    };
  }
  const to = refAbove(config, from, runner, last.launch_provider);
  // The step up carries the launch of the model it picked: on one runner the provider may differ.
  return to === null
    ? { ok: true, model: from, escalation: null, ...launchOfRun(last) }
    : {
        ok: true,
        model: to.model,
        escalation: { from, to: to.model, reason: end },
        ...withLaunch(to),
      };
}

/**
 * The same choice with cost tiers. A tier the TL picked (`pick`) wins, up to the ceiling. Else
 * the first run starts on the tier the rules suggest. After a failed run the new run is one tier
 * above the model of that run, never above the ceiling; a run already at the ceiling repeats it.
 * A model that is in no tier has no tier and is refused.
 */
function chooseTiered(
  config: Config,
  store: RunStore & Pick<Store, "latestCardText"> & HoldStore,
  card: string,
  named: string | undefined,
  pick: TierName | undefined,
  overrideCap: boolean,
  namedLaunch: EngineerLaunch | undefined,
): StartChoice {
  const text = store.latestCardText(card);
  const suggested = suggestTier(config, cardShapeOf(text?.title ?? "", text?.description ?? ""));
  // The tier names its model for the provider of the card's default model.
  const provider = tabledRef(config, store, card)?.provider;
  const at = (
    tier: TierName,
    escalation: Extract<StartChoice, { ok: true }>["escalation"],
    of: string | undefined = provider,
    stay?: EngineerRuntime,
  ): StartChoice => {
    const ref = tierRef(config, tier, of);
    // A retry never changes runner: a provider that names another runner for this tier is refused.
    if (ref.ok && stay !== undefined && (ref.value.runner ?? "claude") !== stay)
      return {
        ok: false,
        refusal: `refused runner: tier ${tier} for provider ${of} runs ${ref.value.runner ?? "claude"}, but the failed run used ${stay}; a retry stays on its runner (set tiers.${tier}.${of})`,
      };
    return ref.ok
      ? {
          ok: true,
          model: ref.value.model,
          escalation,
          tier: { tier, suggested },
          ...withLaunch(ref.value),
        }
      : { ok: false, refusal: `refused tier: ${ref.error}` };
  };
  if (named !== undefined) return namedChoice(config, named, suggested, namedLaunch);
  const runs = store.engineerRowsOf(card);
  // A new card whose default provider is held starts on the other provider, when it may.
  const first = (tier: TierName): StartChoice => {
    const other =
      runs.length === 0
        ? heldSwitch(config, store, card, tier, tabledRef(config, store, card))
        : null;
    return other === null ? at(tier, null) : at(tier, null, other);
  };
  if (pick !== undefined) return first(pick);
  const last = runs.at(-1);
  const end = last === undefined ? "done" : runEnd(store, card, last, null);
  if (last === undefined) return first(suggested);
  if (end === "done" || end === "live") return at(suggested, null);
  const runner = runnerOfRun(last);
  const failed = failedRuns(store, card, runner);
  const maxEscalations = escalationLimit(
    config,
    runner,
    Math.max(MIN_ESCALATIONS, TIER_NAMES.length - 1),
  );
  if (failed > maxEscalations)
    return capRefusal(card, maxEscalations, end, restartRef(config, overrideCap), runner);
  if (last.launch_model === undefined || last.launch_model === null) return at(suggested, null);
  const from = tierEntryOfModel(config, last.launch_model, {
    runner,
    provider: last.launch_provider,
  });
  if (!from.ok) return { ok: false, refusal: `refused unknown-tier: ${from.error}` };
  // A step up stays on the provider, so the runner, of the run that failed.
  const kept = from.value.ref.provider;
  const up = tierAbove(config, from.value.tier);
  if (up === null) return at(from.value.tier, null, kept, runner);
  const next = at(up, null, kept, runner);
  if (!next.ok) return next;
  return { ...next, escalation: { from: last.launch_model, to: next.model, reason: end } };
}

/**
 * The provider of the same tier on the other runner when the default model's runner is held and
 * the other one may start; else null and the start stays as it is (the held start then waits).
 * The other runner must be enabled, free of a hold, accepted by the Codex settings check and, for
 * Codex, listed by a machine.
 */
function heldSwitch(
  config: Config,
  store: HoldStore,
  card: string,
  tier: TierName,
  dflt: ModelRef | undefined,
): string | null {
  if (config.tiers === undefined || dflt === undefined) return null;
  const runner: EngineerRuntime = dflt.runner ?? "claude";
  const other: EngineerRuntime = runner === "claude" ? "codex" : "claude";
  const now = store.now();
  if (activeHold(store, runner, now) === null || activeHold(store, other, now) !== null)
    return null;
  if (!otherMayStart(config, store, card, other)) return null;
  for (const provider of Object.keys(config.tiers[tier])) {
    const ref = tierRef(config, tier, provider);
    if (ref.ok && (ref.value.runner ?? "claude") === other) return provider;
  }
  return null;
}

/** True when the config enables `runner`, its settings check passes and, for Codex, a machine lists it. */
function otherMayStart(config: Config, store: HoldStore, card: string, runner: EngineerRuntime) {
  return (
    runnerRefusal(config, runner) === null &&
    codexConfigRefusal(config, store, { card, runner }) === null &&
    (runner !== "codex" ||
      machineListsRunner(config.machines ?? {}, runner) ||
      standaloneCodexHost(config, process.env.DEVD_SESSION_PLATFORM ?? process.platform))
  );
}

/** An owner's raw model name: it must be in a tier, and the tier must not be above the ceiling. */
function namedChoice(
  config: Config,
  named: string,
  suggested: TierName,
  launch: EngineerLaunch | undefined,
): StartChoice {
  // The alias the owner named fixes the runner and provider; a bare model name is Claude.
  const entry = tierEntryOfModel(config, named, {
    runner: launch?.runner ?? "claude",
    provider: launch?.provider,
  });
  if (!entry.ok) return { ok: false, refusal: `refused unknown-tier: ${entry.error}` };
  const allowed = tierAllowed(config, entry.value.tier);
  if (!allowed.ok) return { ok: false, refusal: `refused tier: ${allowed.error}` };
  // A bare model name keeps its legacy request: only an alias, which carries a launch, names one.
  return {
    ok: true,
    model: named,
    escalation: null,
    tier: { tier: entry.value.tier, suggested },
    ...(launch === undefined ? {} : withLaunch(entry.value.ref)),
  };
}
