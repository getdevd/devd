import { join } from "node:path";
import { devdHome } from "../core/config.ts";
import { parseDecisionLine, readDecisions } from "../core/decisions.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { activeParks, parkExpired } from "./park.ts";

/** The card ids that an open standing decision of `decisions.md` names. */
function decisionCards(text: string, now: number): Set<string> {
  const cards = new Set<string>();
  for (const line of text.split("\n")) {
    const d = parseDecisionLine(line);
    if (d !== null && d.until !== null && Date.parse(d.until) <= now) continue;
    for (const m of line.matchAll(/(?<![A-Za-z0-9-])[A-Z][A-Z0-9]*-\d+(?![A-Za-z0-9-])/g))
      cards.add(m[0]);
  }
  return cards;
}

/**
 * The cards the audit sends no line for: a card that a park holds on purpose (the parked flag
 * in the store, not past its expiry) and a card that an open standing decision of
 * `decisions.md` names by id. Both mean someone already decided to leave the card alone.
 */
export function settledCards(
  store: Store,
  env: Readonly<Record<string, string | undefined>> | undefined,
  now: number,
): Set<string> {
  const settled = new Set<string>();
  for (const [card, park] of activeParks(store)) if (!parkExpired(park, now)) settled.add(card);
  if (env !== undefined) {
    const decisions = readDecisions(join(devdHome(env), "decisions.md"));
    if (decisions.ok) for (const card of decisionCards(decisions.value, now)) settled.add(card);
  }
  return settled;
}

/** The card a finding is about: its own card, else the card of its session. */
export function cardOfFinding(
  found: { readonly card: string | null; readonly session: string | null },
  store: Store,
): string | null {
  if (found.card !== null) return found.card;
  const row: SessionRow | null = found.session === null ? null : store.getSession(found.session);
  return row?.card_id ?? null;
}
