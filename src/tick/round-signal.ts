import type { Config } from "../core/config.ts";
import { tierAbove, tierOfModel } from "../core/tiers.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** The review rounds a card may use before the TL is told, when config sets no `step_up_rounds`. */
export const DEFAULT_STEP_UP_ROUNDS = 5;

type Signal = { readonly card: string; readonly line: string };

/** What the TL is told: the next tier up, or that none is open because of `max_tier`. */
function lineOf(
  config: Config,
  card: string,
  rounds: number,
  limit: number,
  model: string,
): string {
  const head = `devd tick: ${card} has used ${rounds} review rounds, over the limit of ${limit}.`;
  const tier = tierOfModel(config, model);
  if (!tier.ok)
    return `${head} Its model is in no tier, so devd cannot name a tier up. You decide.`;
  const up = tierAbove(config, tier.value);
  if (up !== null)
    return `${head} It runs on the ${tier.value} tier; it may need a new run on the ${up} tier. You decide.`;
  return `${head} It runs on the ${tier.value} tier, the highest max_tier allows; a higher tier needs the owner to raise max_tier. You decide.`;
}

/** The live Engineers of the project whose card is over the round limit and has a tier above its own. */
function dueSignals(ctx: TickCtx, project: string): Signal[] {
  const limit = ctx.config.step_up_rounds ?? DEFAULT_STEP_UP_ROUNDS;
  const due: Signal[] = [];
  for (const row of ctx.store.listSessions()) {
    const card = row.card_id;
    const live = row.role === "engineer" && row.status !== "gone" && row.project === project;
    if (!live || card === null || row.launch_model === undefined) continue;
    if (ctx.store.eventExists("tick.round-signal", { card })) continue;
    const rounds = ctx.store.reviewBudget(card).rounds_used;
    if (rounds <= limit) continue;
    due.push({ card, line: lineOf(ctx.config, card, rounds, limit, row.launch_model) });
  }
  return due;
}

/**
 * Rule: tells `tl:<project>` once per card when a live Engineer's card has used more review
 * rounds than `step_up_rounds`, and its model's tier has a tier above it within `max_tier`.
 * The TL decides; devd never changes the model of a running session. A `tick.round-signal`
 * event, written after a delivered tell, holds the card, so a later tick or a new process
 * stays silent and a failed tell retries.
 */
export async function roundSignal(ctx: TickCtx, project: string): Promise<void> {
  if (ctx.config.tiers === undefined) return;
  for (const { card, line } of dueSignals(ctx, project)) {
    try {
      const res = await ctx.tell(
        ["tell", `tl:${project}`, line],
        undefined,
        undefined,
        "round-signal",
      );
      if (res.exitCode === 0) ctx.store.appendEvent("tick.round-signal", { card, project });
      else
        recordError(
          ctx,
          project,
          card,
          "record",
          `tell tl:${project} failed (exit ${res.exitCode})`,
        );
    } catch (e) {
      recordError(ctx, project, card, "record", e);
    }
  }
}
