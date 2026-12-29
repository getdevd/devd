import { CardId, engineerName, storedKey } from "../core/ids.ts";
import type { EventRow, SessionRow } from "../core/store.ts";
import {
  describeCardError,
  type FocusRead,
  listCards,
  type OpenConnection,
  withMilestoneList,
} from "../trackers/cards.ts";
import { cardLabel } from "./card-label.ts";
import { connectionOf } from "./finish.ts";
import { focusHeld } from "./focus-held.ts";
import { staleLine } from "./lines.ts";
import { isParked, ownerNeedsOf } from "./park.ts";
import { type FlagWritten, recordError, recordFlag, type TickCtx } from "./pass.ts";
import { openWaitStops } from "./wait-stop.ts";

/** A started card with no Engineer and no landing for this long (ms) is flagged. */
const STALE_AFTER_MS = 6 * 3_600_000;

const cardOf = (e: EventRow): string | null =>
  typeof e.data.card === "string" ? e.data.card : null;

/**
 * True when no Engineer row runs the card and its newest row did not end by a rule of its own.
 * A row that devd stopped for a stated wait holds the card while its stop is open: the resume of
 * the stop is level-triggered, so no grace time is needed.
 */
export function noEngineer(
  ctx: Pick<TickCtx, "store" | "life">,
  card: string,
  sessions?: readonly SessionRow[],
): boolean {
  const rows = (sessions ?? ctx.store.listSessions()).filter(
    (r) => r.name === engineerName(storedKey(card)),
  );
  if (rows.some((r) => r.status === "running" || r.status === "waiting-in-hook")) return false;
  let newest: (typeof rows)[number] | undefined;
  for (const r of rows) if (newest === undefined || r.started_at >= newest.started_at) newest = r;
  if (newest === undefined) return true;
  if (newest.exit_reason === null || newest.exit_reason === "blocked") return false;
  // The stop reason proves this row is the one that waits; the open stop carries the end.
  if (newest.stop_reason?.startsWith("waiting: ") === true) {
    if (openWaitStops(ctx).has(newest.session_id)) return false;
  }
  return true;
}

function isStale(ctx: TickCtx, card: string, sessions: readonly SessionRow[]): boolean {
  if (!noEngineer(ctx, card, sessions)) return false;
  if (ctx.store.hasCardDone(card)) return false;
  const id = CardId.safeParse(card);
  return !id.success || ctx.store.getCard(id.data)?.merge_time == null;
}

/** True when the card waits on a person by design: its blocker waits on the EM or an owner need is open. */
function waitsByDesign(ctx: TickCtx, project: string, card: string): boolean {
  if (
    ctx.store.listBlockers({ card }).some((b) => b.state === "open" && !b.owner.startsWith("tl:"))
  )
    return true;
  return ownerNeedsOf(ctx.store, ctx.config, project, card).length > 0;
}

/** The newest spell event of each card of the project; a seen event is an open spell. */
function openSpells(ctx: TickCtx, project: string): Map<string, EventRow> {
  const spells = new Map<string, EventRow>();
  for (const e of ctx.store.eventsOfKind("tick.stale-seen", "tick.stale-clear")) {
    const card = cardOf(e);
    if (card !== null && e.data.project === project) spells.set(card, e);
  }
  return spells;
}

/** The started cards of the project that are stale now, with their state names. */
async function staleNow(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  list: typeof listCards,
): Promise<Map<string, string> | null> {
  const focus: FocusRead = { steps: {}, refused: [] };
  const listed = await list(
    { store: ctx.store, clock: ctx.life.clock },
    open,
    false,
    false,
    undefined,
    focus,
  );
  // A card the focus rule leaves out is work the plan sets aside: it is not stale.
  const aside = new Set(focus.refused.map((r) => r.card));
  // A milestone focus has no step list: the same rule reads the open cards itself.
  if (open.focusEpics === undefined)
    for (const c of await focusHeld(withMilestoneList(ctx.store, open))) aside.add(c);
  if (!listed.ok) {
    recordError(ctx, project, null, "card", describeCardError(listed.error));
    return null;
  }
  const { in_progress, in_review } = open.connection.states;
  const stale = new Map<string, string>();
  const sessions = ctx.store.listSessions();
  for (const c of listed.value)
    if (
      (c.state === in_progress || c.state === in_review) &&
      !aside.has(c.id) &&
      isStale(ctx, c.id, sessions) &&
      // A parked card runs outside devd: its operator owns it, so it is not stale.
      !isParked(ctx.store, c.id, project, ctx.config) &&
      // A card that waits on the EM or the owner by design is not stale.
      !waitsByDesign(ctx, project, c.id)
    )
      stale.set(c.id, c.state);
  return stale;
}

/**
 * Flags each started card of the project that has had no Engineer and no landing for 6 h.
 * A parked card, a card whose blocker waits on the EM and a card with an open owner need are never flagged.
 * A `tick.stale-seen` event starts the clock of a spell; a `tick.stale-clear` ends it.
 */
export async function staleCards(
  ctx: TickCtx,
  project: string,
  flags: FlagWritten[],
  list: typeof listCards = listCards,
): Promise<void> {
  const open = connectionOf(ctx, project);
  if (open === null) return;
  const stale = await staleNow(ctx, project, open, list);
  if (stale === null) return;
  const spells = openSpells(ctx, project);
  for (const [card, e] of spells)
    if (e.kind === "tick.stale-seen" && !stale.has(card))
      ctx.store.appendEvent("tick.stale-clear", { project, card });
  const now = ctx.life.clock.now();
  for (const [card, state] of stale) {
    const seen = spells.get(card);
    if (seen === undefined || seen.kind !== "tick.stale-seen") {
      ctx.store.appendEvent("tick.stale-seen", { project, card });
    } else if (now - seen.at >= STALE_AFTER_MS) {
      const key = `stale:${card}:${seen.id}`;
      const flag = recordFlag(ctx, project, {
        card,
        key,
        text: staleLine(cardLabel(ctx.config, card), state),
      });
      if (flag !== null) flags.push(flag);
    }
  }
}
