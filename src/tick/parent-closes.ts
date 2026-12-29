import type { CardStage } from "../core/card-stage.ts";
import { CardId } from "../core/ids.ts";
import { issueListed } from "../core/issue-allowlist.ts";
import { ok } from "../core/result.ts";
import { hasLocalSupervisor } from "../sessions/local-supervisor.ts";
import {
  describeCardError,
  isClosedState,
  keyIn,
  type OpenConnection,
  readCard,
  rememberRead,
} from "../trackers/cards.ts";
import { liveRead } from "../trackers/request-timing.ts";
import { moveStage } from "../trackers/stage.ts";
import type { TrackerCard } from "../trackers/tracker.ts";
import { TickDeferred } from "./calls.ts";
import { connectionOf } from "./finish.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** The stage a parent takes from the stages of its children, or null while any is open. */
function parentStage(children: readonly CardStage[]): "done" | "canceled" | null {
  if (children.length === 0) return null;
  if (children.some((s) => s !== "done" && s !== "canceled")) return null;
  return children.some((s) => s === "done") ? "done" : "canceled";
}

/** The open cards of the connection, and its recently closed ones; null after a recorded failure. */
async function readCards(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
): Promise<{ opened: TrackerCard[]; closed: TrackerCard[] } | null> {
  const fail = (what: string, kind: string) =>
    recordError(ctx, project, null, "card", `${what} could not be read: ${kind}`);
  const states = await open.tracker.states();
  if (!states.ok) {
    fail("the states", states.error.kind);
    return null;
  }
  const closedIds = states.value.filter((s) => isClosedState(open, s)).map((s) => s.id);
  const openIds = states.value.filter((s) => !isClosedState(open, s)).map((s) => s.id);
  const opened = await open.tracker.cardsInStates(openIds);
  if (!opened.ok) {
    fail("the open cards", opened.error.kind);
    return null;
  }
  const closed =
    closedIds.length === 0 ? ok<TrackerCard[]>([]) : await open.tracker.cardsInStates(closedIds);
  if (!closed.ok) {
    fail("the closed cards", closed.error.kind);
    return null;
  }
  return { opened: opened.value, closed: closed.value };
}

/** True when the card has code or a live session of its own, or is out of the project's list. */
function ownsWork(ctx: TickCtx, project: string, card: string, key: string): boolean {
  return (
    !issueListed(ctx.config, project, card) ||
    hasLocalSupervisor(ctx.store, project, key) ||
    ctx.store.landingCommit(CardId.parse(key)) !== null ||
    ctx.store.liveSessions().some((s) => s.card_id === key)
  );
}

/** The cards that name each card as their parent. */
function childrenOf(cards: readonly TrackerCard[]): Map<string, TrackerCard[]> {
  const found = new Map<string, TrackerCard[]>();
  for (const c of cards)
    if (c.parent !== undefined) found.set(c.parent, [...(found.get(c.parent) ?? []), c]);
  return found;
}

/**
 * Rule: a parent card has no code of its own, so no landing ever closes it. When every child is
 * Done or canceled in devd's own stage, the parent follows: Done when one child is Done, canceled
 * when all are canceled. The tracker's own state of a child never decides; its stage in devd does.
 * A card with a landing or a live session is not a parent without work, and is left alone.
 */
export async function closeParents(ctx: TickCtx, project: string): Promise<void> {
  const open = connectionOf(ctx, project);
  if (open === null) return;
  const read = await readCards(ctx, project, open);
  if (read === null) return;
  const cache = { store: ctx.store, clock: ctx.life.clock };
  // A canceled child that nobody observed yet takes its canceled stage here.
  for (const c of read.closed) rememberRead(cache, open, c);
  const all = [...read.opened, ...read.closed];
  const children = childrenOf(all);
  // A parent the tracker shows closed may still be open in devd: its stage decides, not its state.
  for (const parent of all) {
    const kids = children.get(parent.id) ?? [];
    await closeOne(ctx, project, open, cache, parent, kids);
  }
}

/** Moves one parent to the stage its children give it; a parent with work of its own is left. */
async function closeOne(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  cache: { store: TickCtx["store"]; clock: TickCtx["life"]["clock"] },
  parent: TrackerCard,
  kids: readonly TrackerCard[],
): Promise<void> {
  const key = keyIn(open, parent.id);
  const stage = ctx.store.cardStage(key);
  if (kids.length === 0 || stage === "done" || stage === "canceled") return;
  if (ownsWork(ctx, project, parent.id, key)) return;
  if (parentStage(kids.map((k) => ctx.store.cardStage(keyIn(open, k.id)))) === null) return;
  // The move to Done or Canceled reads the parent and its children from the tracker now (D4):
  // the snapshot of the pass can be older than a card that was reopened since. The guard runs
  // after the scope check, so a parent that devd may not move costs no read.
  let waits = false;
  const guard = async (): Promise<string | null> => {
    for (const c of [parent, ...kids]) {
      const now = await liveRead(() => readCard(open, c.id));
      if (!now.ok) return describeCardError(now.error);
      rememberRead(cache, open, now.value);
      // A child the snapshot showed closed and the tracker shows open now was reopened: it waits.
      if (c !== parent && isClosedState(open, c.state) && !isClosedState(open, now.value.state)) {
        waits = true;
        return "a child was reopened";
      }
    }
    return null;
  };
  try {
    const to = parentStage(kids.map((k) => ctx.store.cardStage(keyIn(open, k.id))));
    if (to === null) return;
    const moved = await moveStage(cache, open, key, to, "parent-closes", {
      currentId: parent.id,
      guard,
      extra: {
        actor: "tick",
        children: kids
          .map((k) => k.id)
          .sort()
          .join(","),
      },
    });
    if (moved.failure !== null && !waits)
      recordError(ctx, project, key, "card", describeFailure(moved.failure));
  } catch (e) {
    if (!(e instanceof TickDeferred)) recordError(ctx, project, key, "card", e);
  }
}

const describeFailure = (f: Parameters<typeof describeCardError>[0] | string): string =>
  typeof f === "string" ? f : describeCardError(f);
