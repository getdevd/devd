import { TIER_NAMES, type TierName } from "../core/config.ts";

/** What `devd metrics models` knows of one card. */
export interface ModelsCard {
  /** The tier of the card's first Engineer run; null when its model is in no tier. */
  readonly tier: TierName | null;
  /** Review rounds the card used. */
  readonly rounds: number;
  /** Steps up the card made across its runs. */
  readonly escalations: number;
  /** Cost of the card's sessions; null when part of it is unpriced. */
  readonly cost_usd: number | null;
}

export interface ModelsRow {
  /** A tier, or `unknown` for cards whose first model is in no tier. */
  readonly tier: TierName | "unknown";
  readonly cards: number;
  readonly avg_rounds: number;
  /** Cards that made at least one step up. */
  readonly stepped_up: number;
  readonly cost_usd: number | null;
}

const ORDER: readonly (TierName | "unknown")[] = [...TIER_NAMES, "unknown"];

/** One row for each tier that has a card, cheapest first; unknown last. */
export function buildModelsReport(cards: readonly ModelsCard[]): ModelsRow[] {
  return ORDER.flatMap((tier) => {
    const group = cards.filter((c) => (c.tier ?? "unknown") === tier);
    if (group.length === 0) return [];
    const priced = group.every((c) => c.cost_usd !== null);
    return [
      {
        tier,
        cards: group.length,
        avg_rounds: group.reduce((s, c) => s + c.rounds, 0) / group.length,
        stepped_up: group.filter((c) => c.escalations > 0).length,
        cost_usd: priced ? group.reduce((s, c) => s + (c.cost_usd ?? 0), 0) : null,
      },
    ];
  });
}

export function renderModels(rows: readonly ModelsRow[]): string {
  if (rows.length === 0) return "no cards\n";
  const head = "tier     cards  avg rounds  stepped up  cost";
  const lines = rows.map((r) => {
    const cost = r.cost_usd === null ? "unpriced" : `$${r.cost_usd.toFixed(2)}`;
    return `${r.tier.padEnd(8)} ${String(r.cards).padEnd(6)} ${r.avg_rounds.toFixed(1).padEnd(11)} ${String(r.stepped_up).padEnd(11)} ${cost}`;
  });
  return `${[head, ...lines].join("\n")}\n`;
}
