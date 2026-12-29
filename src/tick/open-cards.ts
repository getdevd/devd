import { HQ_MACHINE } from "../core/config.ts";
import { inOpenProject, listCards } from "../trackers/cards.ts";
import { connectionOf } from "./finish.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** The file of open card ids on a worker, under the worker's home. */
export const OPEN_CARDS_FILE = ".devd/open-cards.txt";

/**
 * The command that replaces the file from stdin. It writes a temporary file next to the file
 * and renames it, so a reader sees the old file or the new one, never a part of either. A
 * failed write leaves the old file whole.
 */
export const PUBLISH_OPEN_CARDS_COMMAND: readonly string[] = [
  "sh",
  "-c",
  `f="$HOME/${OPEN_CARDS_FILE}"; mkdir -p "\${f%/*}" && cat >"$f.tmp" && mv -f "$f.tmp" "$f"`,
];

/** The text of the file: one id per line, no other text. */
export function openCardsText(ids: readonly string[]): string {
  return ids.length === 0 ? "" : `${ids.join("\n")}\n`;
}

/**
 * Rule: reads the open card ids of every configured project and writes them to each worker
 * that takes Engineers. It publishes only when every project was read without error; after a
 * failed read the old file stays and its age is not refreshed, so the cleanup there treats it
 * as old.
 */
export async function publishOpenCards(
  ctx: TickCtx,
  list: typeof listCards = listCards,
): Promise<void> {
  const publish = ctx.seams.worker.publishOpenCards;
  if (publish === undefined) return;
  const workers = Object.entries(ctx.config.machines ?? {})
    .filter(([alias, m]) => alias !== HQ_MACHINE && m.engineers === true)
    .map(([alias]) => alias)
    .sort();
  if (workers.length === 0) return;
  const ids = await readOpenIds(ctx, list);
  if (ids === null) return;
  const text = openCardsText(ids);
  for (const machine of workers) {
    if ((ctx.store.getMachinePower(machine)?.state ?? "running") !== "running") continue;
    try {
      if (!(await publish(machine, text)))
        recordError(ctx, "", null, "row", `the open card file was not written on ${machine}`);
    } catch (e) {
      recordError(ctx, "", null, "row", e);
    }
  }
}

/** The sorted open ids of every configured project, or null when a read failed. */
async function readOpenIds(ctx: TickCtx, list: typeof listCards): Promise<string[] | null> {
  const projects = Object.keys(ctx.config.projects ?? {}).sort();
  if (projects.length === 0) return null;
  const ids = new Set<string>();
  // A card that devd's own state shows as ended is not open, whatever the tracker lists.
  const ended = new Set(ctx.store.endedCards().map((r) => r.card));
  const cache = { store: ctx.store, clock: ctx.life.clock };
  for (const project of projects) {
    const open = connectionOf(ctx, project);
    if (open === null) return null;
    const cards = await list(cache, open, false);
    if (!cards.ok) {
      recordError(ctx, project, null, "card", `open card read failed: ${cards.error.kind}`);
      return null;
    }
    for (const c of cards.value)
      if (
        c.state !== open.connection.states.done &&
        !ended.has(c.id) &&
        (open.project === undefined || inOpenProject(open, c.project))
      )
        ids.add(c.id);
  }
  return [...ids].sort();
}
