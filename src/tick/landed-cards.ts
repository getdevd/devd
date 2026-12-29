import { HQ_MACHINE } from "../core/config.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** The file of landed cards on a worker, under the worker's home. */
const LANDED_CARDS_FILE = ".devd/landed-cards.txt";

/**
 * The command that replaces the file from stdin, as `PUBLISH_OPEN_CARDS_COMMAND` does: a
 * temporary file, then a rename, so a reader never sees a part of a file.
 */
export const PUBLISH_LANDED_CARDS_COMMAND: readonly string[] = [
  "sh",
  "-c",
  `f="$HOME/${LANDED_CARDS_FILE}"; mkdir -p "\${f%/*}" && cat >"$f.tmp" && mv -f "$f.tmp" "$f"`,
];

/** The text of the file: `<card id> <epoch seconds of its newest landing>` per line. */
function landedCardsText(rows: readonly { card: string; at: number }[]): string {
  const lines = rows.map((r) => `${r.card} ${Math.floor(r.at / 1000)}`);
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/**
 * The landed cards, then each card that devd's own state shows as ended (`card.done`, or a move to
 * done or canceled, whatever its project) and has no live session. The tracker's stage is not
 * read: a manual move there never makes a worktree eligible.
 */
function publishedCards(ctx: TickCtx): { card: string; at: number }[] {
  const landed = ctx.store.landedCardsWithoutSession();
  const seen = new Set(landed.map((r) => r.card));
  const live = new Set(ctx.store.liveSessions().map((s) => s.card_id));
  return [
    ...landed,
    ...ctx.store.endedCards().filter((r) => !seen.has(r.card) && !live.has(r.card)),
  ];
}

/**
 * Rule: writes the cards that landed (a `card.landed` event, no live session) and the cards devd's own state shows as ended to each running
 * worker that takes Engineers, in the pass of `publishOpenCards`. When the store read fails it
 * writes nothing, so the file ages and the cleanup there treats it as not read.
 */
export async function publishLandedCards(ctx: TickCtx): Promise<void> {
  const publish = ctx.seams.worker.publishLandedCards;
  if (publish === undefined) return;
  const workers = Object.entries(ctx.config.machines ?? {})
    .filter(([alias, m]) => alias !== HQ_MACHINE && m.engineers === true)
    .map(([alias]) => alias)
    .sort();
  if (workers.length === 0) return;
  let text: string;
  try {
    text = landedCardsText(publishedCards(ctx));
  } catch (e) {
    recordError(ctx, "", null, "row", e);
    return;
  }
  for (const machine of workers) {
    if ((ctx.store.getMachinePower(machine)?.state ?? "running") !== "running") continue;
    try {
      if (!(await publish(machine, text)))
        recordError(ctx, "", null, "row", `the landed card file was not written on ${machine}`);
    } catch (e) {
      recordError(ctx, "", null, "row", e);
    }
  }
}
