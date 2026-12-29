import { devdHome } from "../core/config.ts";
import { CardId, cardRefSafe, trackerId } from "../core/ids.ts";
import { outsideDone } from "../flow/acceptance.ts";
import {
  describeCardError,
  type OpenConnection,
  openKeyFileConnection,
  readCard,
  rememberRead,
} from "../trackers/cards.ts";
import { TickDeferred } from "./calls.ts";
import { deferredFirst, inLane } from "./fair.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** What the repair reads of a pass. */
export type CloseBlockedCtx = Pick<
  TickCtx,
  "config" | "env" | "tracker" | "store" | "failed" | "tally" | "life" | "calls"
>;

/** True when the card's own stage is closed: only a hint, the tracker read confirms a cancel. */
function cachedClosed(ctx: CloseBlockedCtx, card: string): boolean {
  const stage = ctx.store.cardStage(card);
  return stage === "done" || stage === "canceled";
}

/**
 * The cards with a session that is not ended, by project, in order, cards the cache shows closed
 * first. A stopped row with no recorded reason is restore's, unless the cache shows its card
 * closed: a card that an earlier version left open is read and ended like any other.
 */
function blockedCardsByProject(ctx: CloseBlockedCtx): Map<string, string[]> {
  const projects = new Map<string, string[]>();
  // A card whose sessions all ended can still own an open ask: its card end has not run.
  const asking = new Set(ctx.store.cardsOwningOpenAsk());
  const rows = ctx.store
    .listSessions()
    .filter((s) => s.state !== "ended" || (s.card_id !== null && asking.has(s.card_id)));
  const hinted = new Set(
    rows.flatMap((s) => (s.card_id !== null && cachedClosed(ctx, s.card_id) ? [s.card_id] : [])),
  );
  const first = (s: { card_id: string | null }) => (hinted.has(s.card_id ?? "") ? 0 : 1);
  for (const s of rows.sort((a, b) => first(a) - first(b))) {
    if (s.state === "stopped" && s.substate === "unrecorded" && !hinted.has(s.card_id ?? ""))
      continue;
    if (s.project === null || s.card_id === null) continue;
    const cards = projects.get(s.project) ?? [];
    if (!cards.includes(s.card_id)) cards.push(s.card_id);
    projects.set(s.project, cards);
  }
  return projects;
}

/** How long a read that found a card not Done lets the next passes skip that read. */
const BLOCKED_SKIP_MS = 30 * 60 * 1000;

/**
 * True when the card was moved out of Done (or reopened) and nothing accepted it again: no
 * `card.done` and no done override after that move. Its old PASS then no longer shows its state.
 */
function reopenedAfterDone(ctx: CloseBlockedCtx, card: string, connection: string): boolean {
  const reopen = ctx.store
    .cardEventsOfKind(card, "card.moved", "verify.reopened")
    .filter((e) => e.kind === "verify.reopened" || e.data.from === "done")
    .at(-1);
  if (reopen === undefined) return false;
  if (ctx.store.hasCardDone(card)) return false;
  const commit = ctx.store.landingCommit(CardId.parse(card));
  if (commit === null) return false;
  let override = false;
  ctx.store.eachEventNewestFirst(
    "card.override",
    { card, connection, landing: commit, action: "done" },
    () => {
      override = true;
      return false;
    },
    reopen.id,
  );
  return !override;
}

/**
 * Ends a card that devd's own record accepted: it has a landing and a verdict that holds, a
 * waiver or a done override. A card that only landed (its Engineer's `card.done`) is not accepted.
 * A card whose connection is not known is left to the tracker read.
 */
function endAccepted(ctx: CloseBlockedCtx, card: string, connection: string | null): boolean {
  if (connection === null) return false;
  const id = CardId.safeParse(card);
  if (!id.success) return false;
  if (ctx.store.landingCommit(id.data) === null) return false;
  if (outsideDone(ctx.store, card, connection)) return false;
  if (reopenedAfterDone(ctx, card, connection)) return false;
  ctx.store.endCard(card, "done");
  return true;
}

/**
 * Reads the card from the tracker; when it is canceled there, or Done and accepted by devd's
 * own record, stores that and closes its sessions.
 */
async function closeOne(
  ctx: CloseBlockedCtx,
  project: string,
  open: OpenConnection,
  card: string,
): Promise<boolean> {
  const id = cardRefSafe(card);
  if (!id.success) return false;
  if (
    ctx.store.hasRecentCardEvent(
      "card.blocked-checked",
      card,
      null,
      ctx.life.clock.now() - BLOCKED_SKIP_MS,
    )
  )
    return false;
  const held = await open.tracker.openCard?.(trackerId(id.data));
  if (held != null) {
    ctx.store.appendEvent("card.blocked-checked", { card });
    return false;
  }
  const read = await readCard(open, id.data);
  if (!read.ok) {
    recordError(ctx, project, card, "card", describeCardError(read.error));
    return false;
  }
  // The read is stored beside the card's own stage; a person's cancel is taken here.
  rememberRead({ store: ctx.store, clock: ctx.life.clock }, open, read.value);
  const stage = ctx.store.cardStage(card);
  // A Done that devd's own record does not accept leaves the card open: its check still runs.
  const canceled = stage === "canceled";
  const outside = () => !canceled && outsideDone(ctx.store, card, open.name);
  if ((stage !== "done" && !canceled) || outside()) {
    ctx.store.appendEvent("card.blocked-checked", { card });
    return false;
  }
  const before = ctx.store.cardEventsOfKind(card, "card.ended").length;
  ctx.store.endCard(card, canceled ? "canceled" : "done", outside);
  return ctx.store.cardEventsOfKind(card, "card.ended").length > before;
}

/**
 * Ends the sessions of cards that the tracker shows as Done or canceled,
 * for the cards closed outside devd (for example in the Linear page). The state comes from
 * the tracker, not from the cached row, which such a move leaves stale. A failed read
 * is a `tick.error`; the next pass tries again.
 */
export async function closeBlockedOfDoneCards(ctx: CloseBlockedCtx): Promise<void> {
  const projects = blockedCardsByProject(ctx);
  const connections = new Map<string, ReturnType<typeof openKeyFileConnection>>();
  const connectionOf = (project: string) => {
    let open = connections.get(project);
    if (open === undefined) {
      open = openKeyFileConnection(ctx.config, project, devdHome(ctx.env), ctx.tracker);
      connections.set(project, open);
    }
    return open;
  };
  const record: { project: string; checked: string[]; ended: string[] }[] = [];
  // A card that devd itself accepted as Done needs no tracker read: its end is written at once.
  for (const [project, cards] of projects) {
    const open = connectionOf(project);
    const name = open.ok ? open.value.name : null;
    const checked = cards.filter((card) => ctx.store.hasCardDone(card));
    const ended: string[] = [];
    const left = cards.filter((card) => {
      if (!endAccepted(ctx, card, name)) return true;
      ended.push(card);
      return false;
    });
    projects.set(project, left);
    record.push({ project, checked, ended });
  }
  const candidates = [...projects.keys()]
    .sort()
    .flatMap((project) => (projects.get(project) ?? []).map((card) => ({ project, card })));
  inLane(ctx, "close-blocked");
  // A card the cache shows closed is read in a share of its own: a store that an earlier version
  // left with many such cards is swept in a few passes, not at the pace of the shared reads.
  const legacy = candidates.filter((item) => cachedClosed(ctx, item.card));
  const rest = candidates.filter((item) => !cachedClosed(ctx, item.card));
  const sweep = (items: typeof candidates) =>
    readAll(ctx, connections, items, (project, card) => {
      record.find((r) => r.project === project)?.ended.push(card);
    });
  if (legacy.length > 0 && ctx.calls !== undefined)
    await ctx.calls.withOwnShare(LEGACY_SWEEP_MS, LEGACY_SWEEP_READS, () => sweep(legacy));
  else await sweep(legacy);
  await sweep(rest);
  // Written only when the pass ran to its end; a throw is the caller's `tick.error`.
  for (const item of record) ctx.store.appendEvent("tick.done-cleanup", item);
}

/** The time (ms) and the card reads that one pass gives to the cards the cache shows closed. */
const LEGACY_SWEEP_MS = 30_000;
const LEGACY_SWEEP_READS = 40;

/** Reads each card in turn, the cards the last pass left first; a failure of one is its own error. */
async function readAll(
  ctx: CloseBlockedCtx,
  connections: Map<string, ReturnType<typeof openKeyFileConnection>>,
  candidates: readonly { project: string; card: string }[],
  onEnded: (project: string, card: string) => void,
): Promise<void> {
  for (const { project, card } of deferredFirst(ctx, candidates, (item) => item.card)) {
    let open = connections.get(project);
    if (open === undefined) {
      open = openKeyFileConnection(ctx.config, project, devdHome(ctx.env), ctx.tracker);
      connections.set(project, open);
    }
    // A project with no connection or key cannot be read; the key rules report that, not this repair.
    if (!open.ok) continue;
    try {
      if (await closeOne(ctx, project, open.value, card)) onEnded(project, card);
    } catch (e) {
      // A read the pass cap refused waits for the next pass; it is not an error.
      if (e instanceof TickDeferred) continue;
      recordError(ctx, project, card, "card", e);
    }
  }
}
