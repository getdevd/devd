import { HQ_MACHINE } from "../core/config.ts";
import { LOAD_READ_EVENT } from "../machines/resource-gate.ts";
import type { TickCtx } from "./pass.ts";

/**
 * Keeps a load reading of `machine` as an event for the resource gate: when the machine has
 * none, or when it crossed its core count since the last one.
 */
export function recordLoad(
  ctx: Pick<TickCtx, "store">,
  machine: string,
  reading: { readonly load1: number; readonly cores: number },
): void {
  const previous = ctx.store.eventWhere(LOAD_READ_EVENT, { machine }, "newest")?.data;
  const was = previous === undefined ? null : Number(previous.load1) > Number(previous.cores);
  if (was !== reading.load1 > reading.cores)
    ctx.store.appendEvent(LOAD_READ_EVENT, { machine, ...reading });
}

/**
 * Rule: keeps the last load reading of HQ as an event. A worker's reading comes from the `live`
 * call of the orphan check, which stores it with `recordLoad`. A failed read changes nothing.
 */
export function loadUse(ctx: TickCtx): void {
  let reading: { load1: number; cores: number } | null = null;
  try {
    reading = ctx.seams.hostLoad?.() ?? null;
  } catch {
    reading = null;
  }
  if (reading !== null) recordLoad(ctx, HQ_MACHINE, reading);
}
