import { openFindingBlocker } from "./blocker.ts";
import type { Blocker } from "./blockers.ts";
import type { TickCtx } from "./pass.ts";

/** The cards with an unknown-blocker question not yet cleared. */
function openAsks(ctx: TickCtx, project: string): Map<string, number> {
  const open = new Map<string, number>();
  for (const e of ctx.store.eventsOfKind("tick.unknown-blocker", "tick.unknown-clear")) {
    if (e.data.project !== project || typeof e.data.card !== "string") continue;
    if (e.kind === "tick.unknown-blocker") open.set(e.data.card, e.id);
    else open.delete(e.data.card);
  }
  return open;
}

/**
 * Routes one question to the project's TL for each card whose blocker cannot be checked. A
 * card is asked about once while it stays unknown; a pass that finds it checkable again writes
 * `tick.unknown-clear`, so a later unknown asks again. The card stays visibly blocked meanwhile.
 */
export async function askUnknown(
  ctx: TickCtx,
  project: string,
  blockers: readonly Blocker[],
): Promise<void> {
  const open = openAsks(ctx, project);
  const unknown = new Map(blockers.filter((b) => b.kind === "unknown").map((b) => [b.card, b]));
  for (const card of open.keys())
    if (!unknown.has(card)) ctx.store.appendEvent("tick.unknown-clear", { project, card });
  for (const [card, b] of unknown) {
    if (open.has(card)) continue;
    const line =
      `devd tick: ${card} cannot proceed and devd cannot check why: ${b.ref}. ` +
      `Say what clears it, or fix the dependency. It stays blocked until then.`;
    const opened = openFindingBlocker(ctx.store, project, {
      card,
      cause: "card-unknown-blocker",
      detail: line,
    });
    if (!opened) continue;
    ctx.store.appendEvent("tick.unknown-blocker", { project, card, head: b.head });
  }
}
