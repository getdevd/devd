import { engineerName, storedKey } from "../core/ids.ts";
import type { SessionRow } from "../core/store.ts";
import { MAIN_GREEN_EVENT, releasedText } from "./base-red.ts";
import type { TickCtx } from "./pass.ts";

/** Resumes one stopped session with a message; the rule hands in the tick's own resume step. */
export type ResumeWith = (
  s: { session: SessionRow; card: string; key: string },
  message: string,
) => Promise<void>;

/** How long after `main.green` a stopped Engineer of a named card is still resumed. */
const RESUME_WINDOW_MS = 24 * 3600 * 1000;

const engineerOf = (ctx: Pick<TickCtx, "store">, card: string): SessionRow | undefined =>
  ctx.store
    .sessionsNamed(engineerName(storedKey(card)))
    .filter((r) => r.verifier !== true)
    .findLast(() => true);

/** The stopped Engineer of `card` that this event has not yet resumed, with its once-only key. */
function pending(
  ctx: Pick<TickCtx, "store">,
  project: string,
  card: unknown,
  eventId: number,
): { session: SessionRow; card: string; key: string } | null {
  if (typeof card !== "string") return null;
  const session = engineerOf(ctx, card);
  if (session === undefined || session.status !== "gone" || session.project !== project)
    return null;
  if (ctx.store.hasCardDone(card)) return null;
  const key = `main-green-resume:${eventId}:${card}`;
  return ctx.store.hasTickAct(key) ? null : { session, card, key };
}

/**
 * Resumes the stopped Engineer of each card that a `main.green` event names, with the message
 * the release tells a live one. The resume step holds the slot and resume limits: a resume that
 * finds no free slot is not recorded, so a later pass tries again. Each event and card resume once.
 */
export async function resumeReleased(
  ctx: Pick<TickCtx, "store">,
  project: string,
  resume: ResumeWith,
): Promise<void> {
  const since = ctx.store.now() - RESUME_WINDOW_MS;
  for (const green of ctx.store.eventsOfKind({ since }, MAIN_GREEN_EVENT)) {
    const { cards, commit } = green.data;
    if (!Array.isArray(cards) || typeof commit !== "string") continue;
    for (const card of cards) {
      const at = pending(ctx, project, card, green.id);
      if (at !== null) await resume(at, releasedText(commit));
    }
  }
}
