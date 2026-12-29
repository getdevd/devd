import { HQ_MACHINE, modelSet } from "../core/config.ts";
import { addOwnerNeed } from "../core/owner-need.ts";
import { newModelKey, newModelNeedText, newModels } from "../metrics/new-model.ts";
import { loadPriceRows, newestRowDate } from "../metrics/prices.ts";
import type { TickCtx } from "./pass.ts";
import { tellEm } from "./tell-em.ts";

/** A model whose newest price row is older than this many days is stale. */
const STALE_AFTER_DAYS = 90;
/** A model a turn used within this many days is in use. */
const IN_USE_DAYS = 14;
const DAY_MS = 86_400_000;
/** The model name of an entry that no model produced. */
const SYNTHETIC_MODEL = "<synthetic>";
/** The card that holds each price need: it has no live Engineer, so the need stops no session. */
const PRICE_NEED_CARD = "devd-prices";

/**
 * Rule: tells the EM once per model and newest-row date when a model in use has no price row,
 * or its newest row is older than 90 days. A model is in use when the config names it or a
 * turn used it in the last 14 days. A `tick.price-stale-told` event, written after a delivered
 * tell, holds `<model>|<newest row date or none>` as its key, so a later tick in a new process
 * stays silent, a failed tell retries, and any new row (a new date) clears the notice.
 */
export async function stalePrices(ctx: TickCtx, project: string): Promise<void> {
  const now = ctx.life.clock.now();
  const rows = await loadPriceRows(ctx.env, ctx.config, ctx.life.clock);
  const inUse = new Set([
    ...modelSet(ctx.config),
    ...ctx.store.turnModelsSince(now - IN_USE_DAYS * DAY_MS),
  ]);
  inUse.delete(SYNTHETIC_MODEL);
  const limit = new Date(now - STALE_AFTER_DAYS * DAY_MS).toISOString().slice(0, 10);
  for (const model of [...inUse].sort()) {
    const newest = newestRowDate(rows, model);
    if (newest !== null && newest >= limit) continue;
    const key = `${model}|${newest ?? "none"}`;
    if (ctx.store.eventExists("tick.price-stale-told", { key })) continue;
    const line =
      newest === null
        ? `${model} is in use and has no price row; run devd prices update`
        : `${model} is in use and its newest price row is from ${newest}, over ${STALE_AFTER_DAYS} days old; run devd prices update`;
    if (await tellEm(ctx, project, "prices", line, "price-stale"))
      ctx.store.appendEvent("tick.price-stale-told", { project, key });
  }
  await askForNewModelPrices(ctx, rows);
}

/**
 * Adds one owner need for each provider and model whose first turn no price row covers. A
 * `tick.price-need-raised` event keyed by provider and model keeps a second need from being
 * added, also after the need is closed. No rate is made: the model stays unpriced until rows exist.
 */
async function askForNewModelPrices(
  ctx: TickCtx,
  rows: Awaited<ReturnType<typeof loadPriceRows>>,
): Promise<void> {
  const first = ctx.store.firstTurnOfModels();
  for (const m of newModels(first, rows, ctx.config)) {
    const key = newModelKey(m);
    if (ctx.store.eventExists("tick.price-need-raised", { key })) continue;
    addOwnerNeed(ctx.store, {
      card: PRICE_NEED_CARD,
      what: newModelNeedText(m),
      env: null,
      machine: HQ_MACHINE,
      project: null,
      by: "devd",
    });
    ctx.store.appendEvent("tick.price-need-raised", { key, card: PRICE_NEED_CARD });
  }
}
