import { engineerName, storedKey } from "../core/ids.ts";
import type { EventRow } from "../core/store.ts";
import {
  inOpenProject,
  keyIn,
  listOpenGraph,
  type OpenConnection,
  type OpenNode,
} from "../trackers/cards.ts";
import { type Blocker, type BlockerFacts, computeBlockers, openAskOf } from "./blockers.ts";
import { TickDeferred } from "./calls.ts";
import { approvedCards, connectionOf, readBoxes, schedulingMembers, workerRoom } from "./finish.ts";
import { activeParks, endsByItself, type Park, parkExpired } from "./park.ts";
import { recordError, type TickCtx } from "./pass.ts";

const DEFAULT_BACKLOG = "Backlog";

/** The blockers of the project's cards now, computed from the tracker graph and devd's own records. */
export type Stall = {
  readonly blockers: readonly Blocker[];
  /** The Todo cards of the project with no Engineer, blocked or not. */
  readonly todo: readonly string[];
  /** The started cards of the project with no running Engineer. */
  readonly started: readonly string[];
  /** The started cards of the project with a running Engineer that wait on a dependency or a slot. */
  readonly heldRunning: readonly string[];
  /** Free worker slots; null when the config lists no machines. */
  readonly room: number | null;
};

const backlogOf = (open: OpenConnection): string =>
  open.connection.states.backlog ?? DEFAULT_BACKLOG;

/** True when a live Engineer session runs the card. */
const running = (ctx: TickCtx, card: string): boolean =>
  ctx.store.hasSessionNamedIn(engineerName(storedKey(card)), ["running", "waiting-in-hook"]);

/** What kind of subject a card is: a Todo card, another started card, or none (other project, backlog, running). */
function subjectOf(ctx: TickCtx, open: OpenConnection, n: OpenNode): "todo" | "started" | null {
  if (
    !inOpenProject(open, n.project, n.projectId) ||
    n.state === backlogOf(open) ||
    running(ctx, keyIn(open, n.id))
  )
    return null;
  return n.state === open.connection.states.ready ? "todo" : "started";
}

/**
 * Computes the blockers of every open card of the project with no running Engineer: a Todo card
 * or a started card. Reads the tracker once. Null when it cannot be read;
 * the caller keeps its state.
 */
export async function computeStall(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
): Promise<Stall | null> {
  const nodes = await listOpenGraph(ctx.store, open);
  if (!nodes.ok) return null;
  const { done } = open.connection.states;
  const backlog = backlogOf(open);
  await readBoxes(ctx);
  const room = ctx.config.machines === undefined ? null : workerRoom(ctx, project).room;
  const { members, complete } = await schedulingMembers(ctx, open, nodes.value.nodes);
  if (!complete) return null;
  const candidates = members.filter(
    (node) => node.state === backlog || node.state === open.connection.states.ready,
  );
  let approved: ReadonlySet<string>;
  try {
    approved = await approvedCards(ctx, open, candidates);
  } catch (error) {
    if (error instanceof TickDeferred) return null;
    throw error;
  }
  const facts: BlockerFacts = {
    graph: new Map(nodes.value.nodes.map((n) => [n.id, n])),
    parks: activeParks(ctx.store, project),
    now: ctx.life.clock.now(),
    room,
    specPassed: (card) => approved.has(card),
    openAsk: (card) => openAskOf(ctx.store, keyIn(open, card)),
    backlog,
    ready: open.connection.states.ready,
    done,
  };
  const blockers: Blocker[] = [];
  const todo: string[] = [];
  const started: string[] = [];
  const heldRunning: string[] = [];
  for (const n of members) {
    if (
      running(ctx, keyIn(open, n.id)) &&
      inOpenProject(open, n.project, n.projectId) &&
      n.state !== backlog &&
      computeBlockers(n.id, facts).some((b) => b.kind === "dependency" || b.kind === "slots")
    )
      heldRunning.push(n.id);
    const subject = subjectOf(ctx, open, n);
    if (subject === null) continue;
    if (subject === "todo") todo.push(n.id);
    else started.push(n.id);
    // A chain that ends outside the milestone set is the outside-blocker rule's to report.
    blockers.push(...computeBlockers(n.id, facts).filter((b) => !nodes.value.outside.has(b.head)));
  }
  return { blockers, todo, started, heldRunning, room };
}

/**
 * Writes `tick.not-started` for each blocked Todo card when its reason or head changed, and
 * `none` when a card that had a reason is free again, so the TL view never keeps a stale reason.
 */
export function recordNotStarted(
  ctx: TickCtx,
  project: string,
  blockers: readonly Blocker[],
  todo: readonly string[],
): void {
  const latest = ctx.store.latestNotStarted(project, todo);
  // A card with several heads shows the first.
  const by = new Map<string, Blocker>();
  for (const b of blockers) if (!by.has(b.card)) by.set(b.card, b);
  for (const card of todo) {
    const b = by.get(card);
    const was = latest.get(card);
    try {
      if (b === undefined) {
        if (was !== undefined && was.reason !== "none")
          ctx.store.appendEvent("tick.not-started", { project, card, reason: "none" });
      } else if (
        was?.reason !== b.kind ||
        was.head !== b.head ||
        was.ref !== b.ref ||
        was.condition !== b.condition
      ) {
        ctx.store.appendEvent("tick.not-started", {
          project,
          card,
          reason: b.kind,
          head: b.head,
          ref: b.ref,
          condition: b.condition,
        });
      }
    } catch (e) {
      recordError(ctx, project, card, "record", e);
    }
  }
}

/** Clears an expiry notice once an Engineer of the project started after it. */
function clearStarted(ctx: TickCtx, project: string, events: readonly EventRow[]): void {
  const sessions = ctx.store.listSessions();
  for (const e of events) {
    if (e.kind !== "tick.park-expired" || typeof e.data.card !== "string") continue;
    const card = e.data.card;
    const cleared = events.some(
      (c) => c.kind === "tick.park-expired-clear" && c.data.park === e.data.park,
    );
    const started = sessions.some(
      (r) => r.role === "engineer" && r.project === project && r.started_at > e.at,
    );
    if (!cleared && started)
      ctx.store.appendEvent("tick.park-expired-clear", {
        project,
        card,
        park: e.data.park ?? null,
      });
  }
}

/** Expired parks: each is told to the EM once; an Engineer that starts on the card clears it. */
export async function parkExpiry(ctx: TickCtx, project: string): Promise<void> {
  const open = connectionOf(ctx, project);
  if (open === null) return;
  const now = ctx.life.clock.now();
  const events = ctx.store.eventsOfKind("tick.park-expired", "tick.park-expired-clear");
  const expired = [...activeParks(ctx.store, project).values()].filter(
    (p) => !endsByItself(p) && parkExpired(p, now),
  );
  const told = (p: Park) =>
    events.some((e) => e.kind === "tick.park-expired" && e.data.park === p.id);
  clearStarted(ctx, project, events);
  for (const p of expired) {
    if (told(p)) continue;
    const line =
      `devd tick: ${project} park on ${p.card} expired at ${new Date(p.until ?? 0).toISOString()}. ` +
      `It stays until the operator lifts it (devd card unpark ${p.card}) or renews it. ` +
      `Park ${p.reason === "" ? "" : `operator note: "${p.reason}", `}set by ${p.by}.`;
    const res = await ctx.tell(["tell", "em", line], undefined, undefined, "park-expired");
    if (res.exitCode !== 0) {
      recordError(
        ctx,
        project,
        p.card,
        "record",
        `tell em failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
      continue;
    }
    ctx.store.appendEvent("tick.park-expired", { project, card: p.card, park: p.id });
  }
}
