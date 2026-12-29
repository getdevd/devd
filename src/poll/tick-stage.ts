import type { Clock } from "../core/clock.ts";
import { type Config, tickIntervalSeconds } from "../core/config.ts";
import type { Store } from "../core/store.ts";

/** A tick event older than this is stale, or three poll intervals when that is longer. */
const STALE_AFTER_S = 600;

/** The newest `tick.beat` or `tick.skipped` event. */
const newestTick = (store: Store) => store.newestEventOfKind("tick.beat", "tick.skipped");

/**
 * Tells the owner once when no tick event is newer than the stale limit. It tells again only
 * after a newer tick event. With no tick event there is nothing to compare, so it does not tell.
 */
export function tellStaleTick(store: Store, clock: Clock, config: Config): void {
  const newest = newestTick(store);
  if (newest === null) return;
  const age = (clock.now() - newest.at) / 1000;
  if (age <= Math.max(STALE_AFTER_S, 3 * tickIntervalSeconds(config))) return;
  const told = store.newestEventOfKind("tick.stale-told");
  if (told !== null && typeof told.data.last === "number" && told.data.last >= newest.id) return;
  store.addDevdMessage({
    kind: "tick-stale",
    type: "message",
    from: "poll",
    to: "owner",
    text: `BLOCKED: devd tick has not run for ${Math.floor(age / 60)} minutes; check devd poll output for warnings`,
    class: "BLOCKED",
    owner_must_clear: true,
  });
  store.appendEvent("tick.stale-told", { last: newest.id });
}

/** The owner hears of a stall when no `tick.run` event is newer than this. */
const TICK_STALL_AFTER_MS = 15 * 60 * 1000;

/**
 * Tells the owner once when the newest `tick.run` is older than `TICK_STALL_AFTER_MS`. The
 * alarm is one `tick.stall-told` event that names the `tick.run` it was told for: a newer
 * `tick.run` clears it, and a later stall tells again. With no `tick.run` there is nothing to
 * compare, so it does not tell. It runs as its own scheduled command, not inside a poll pass,
 * so a pass that never ends cannot silence it. Returns true when it told.
 */
export function checkTickStall(store: Store, clock: Clock): boolean {
  const newest = store.newestEventOfKind("tick.run");
  if (newest === null) return false;
  const age = clock.now() - newest.at;
  if (age <= TICK_STALL_AFTER_MS) return false;
  // The state read and the write are one transaction: of two checks only one tells.
  return store.atomicallyNow(() => {
    const told = store.newestEventOfKind("tick.stall-told");
    if (told !== null && typeof told.data.last === "number" && told.data.last >= newest.id) {
      return false;
    }
    store.addDevdMessage({
      kind: "tick-stale",
      type: "message",
      from: "poll",
      to: "owner",
      text: `BLOCKED: devd tick has not finished a pass for ${Math.floor(age / 60_000)} minutes; check devd poll and devd.log`,
      class: "BLOCKED",
      owner_must_clear: true,
    });
    store.appendEvent("tick.stall-told", { last: newest.id });
    return true;
  });
}
