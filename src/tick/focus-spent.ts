import type { EventRow, Store } from "../core/store.ts";
import type { FlagWritten } from "./pass.ts";

/** The newest `tick.focus` event of the project, or null. */
function newestFocus(store: Pick<Store, "eachEventNewestFirst">, project: string): EventRow | null {
  let found: EventRow | null = null;
  store.eachEventNewestFirst(
    "tick.focus",
    { project },
    (e) => {
      found = e;
      return false;
    },
    0,
    1,
  );
  return found;
}

/**
 * The id that marks one spent spell of the focus list: the id of the last `tick.focus` event
 * of the project that was not spent. A spent event carries the mark of the spell it belongs to.
 */
export function spentMark(
  store: Pick<Store, "eachEventNewestFirst">,
  project: string,
  list: readonly string[],
): number {
  const last = newestFocus(store, project);
  if (last === null) return 0;
  const carried = last.data.spent_after;
  // A spell carries over only for the same list: a changed list starts a new spell.
  const same = Array.isArray(last.data.list) && last.data.list.join(",") === list.join(",");
  return typeof carried === "number" && same ? carried : last.id;
}

/**
 * One owner notice when every step of the project's `focus_epic` list has no open card. The
 * guard stays: a finished list still refuses every card outside it. The key holds the project,
 * the list and the spell, so the notice comes again only for a new list or after a step had an
 * open card again.
 */
export function focusSpentFlags(
  ctx: { readonly store: Pick<Store, "eachEventNewestFirst" | "eventsWithKey"> },
  project: string,
  list: readonly string[] | undefined,
  flags: FlagWritten[],
): void {
  if (list === undefined || list.length === 0) return;
  const last = newestFocus(ctx.store, project);
  if (last === null || typeof last.data.spent_after !== "number") return;
  const seen = last.data.list;
  if (!Array.isArray(seen) || seen.join(",") !== list.join(",")) return;
  const key = `focus-spent:${project}:${list.join(",")}:${last.data.spent_after}`;
  if (ctx.store.eventsWithKey("tick.notice", key).length > 0) return;
  flags.push({
    card: project,
    key,
    text: `${project} has been held by a finished focus list: every step of ${list.join(", ")} has no open card, so devd refuses every card outside it; set a new focus_epic list or remove it to end the hold`,
    levels: ["owner"],
  });
}
