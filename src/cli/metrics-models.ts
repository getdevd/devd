import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  TierName,
} from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { tierOfModel } from "../core/tiers.ts";
import { buildCost } from "../metrics/cost.ts";
import { buildModelsReport, renderModels } from "../metrics/models.ts";
import { datedPricer, readPriceRows } from "../metrics/prices.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { sessionCostInput } from "./metrics.ts";

const ModelsFlags = z.strictObject({ json: z.boolean().optional() });

type StoredPick = { readonly data: Readonly<Record<string, unknown>> };

/**
 * The tier of a card's first run: the tier stored when the run started, so a later change of
 * the tier models moves no old card. A run from before tiers falls back to its model.
 */
export function firstTier(
  config: Config,
  run: { readonly session_id: string; readonly launch_model?: string | undefined } | undefined,
  picks: readonly StoredPick[],
): TierName | null {
  if (run === undefined) return null;
  const stored = TierName.safeParse(
    picks.find((p) => p.data.session === run.session_id)?.data.tier,
  );
  if (stored.success) return stored.data;
  if (run.launch_model === undefined) return null;
  const found = tierOfModel(config, run.launch_model);
  return found.ok ? found.value : null;
}

/** `devd metrics models`: for each card type and size, cards run, start model, steps up, cost. */
export function metricsModelsCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(args, { json: { type: "boolean" } }, ModelsFlags);
  if (!flags.ok) {
    deps.err(`devd metrics models: ${flags.error}\n`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd metrics models: ${describeStoreError(opened.error)}\n`);
    return EXIT_USAGE;
  }
  const store = opened.value;
  try {
    const sessions = store.listSessions();
    const cost = buildCost(
      sessions.map((r) => sessionCostInput(r, store.sessionTurns(r.session_id))),
      [],
      datedPricer(readPriceRows(deps.env, config.value, deps.clock), config.value),
      [],
      0,
      Number.MAX_SAFE_INTEGER,
    );
    const escalated = store.eventsOfKind("engineer.escalated");
    const picks = store.eventsOfKind("engineer.tier");
    const cards = store.listCards().flatMap((c) => {
      const runs = sessions
        .filter((r) => r.role === "engineer" && r.card_id === c.card_id)
        .sort((a, b) => a.started_at - b.started_at);
      if (runs.length === 0) return [];
      return [
        {
          tier: firstTier(config.value, runs[0], picks),
          rounds: store.reviewBudget(c.card_id).rounds_used,
          escalations: escalated.filter((e) => e.data.card === c.card_id).length,
          cost_usd: cost.direct_by_card[c.card_id]?.cost_usd ?? null,
        },
      ];
    });
    const rows = buildModelsReport(cards);
    deps.out(flags.value.json === true ? `${JSON.stringify(rows, null, 2)}\n` : renderModels(rows));
  } finally {
    store.close();
  }
  return EXIT_OK;
}
