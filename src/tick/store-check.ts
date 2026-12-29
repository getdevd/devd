import type { Store } from "../core/store.ts";
import { openBlocker } from "./blocker.ts";

/** The live store file is checked again only when the last check is this old. */
export const STORE_CHECK_INTERVAL_MS = 10 * 60 * 1000;

const CHECK_EVENT = "store.quick-checked";

/** The blocker's card key and cause: the store belongs to no card, so one name stands for it. */
export const STORE_CHECK_CARD = "store-check";
const STORE_CHECK_CAUSE = "store-quick-check";

/** True when `PRAGMA quick_check` printed exactly `ok`. */
export const quickCheckOk = (lines: readonly string[]): boolean =>
  lines.length === 1 && lines[0] === "ok";

/**
 * Runs `PRAGMA quick_check` on the live store file, never on a `VACUUM INTO` copy (a copy
 * hides a page that two tables reference), at most once in `STORE_CHECK_INTERVAL_MS`. When it
 * does not print `ok`, one blocker is opened for the TL of `project`; a repeat finds the open
 * row. `quickCheck` is a test seam. The detail holds the first lines of the report, which name pages and tables, no row value.
 * Returns "skipped" when the interval has not passed.
 */
export function checkLiveStore(
  store: Store,
  project: string,
  quickCheck: () => readonly string[] = () => store.quickCheck(),
): "skipped" | "ok" | "damaged" {
  const last = store.newestEventOfKind(CHECK_EVENT);
  if (last !== null && store.now() - last.at < STORE_CHECK_INTERVAL_MS) return "skipped";
  let lines: readonly string[];
  try {
    lines = quickCheck();
  } catch (e) {
    // A file too damaged to read is a failed check, not a tick error.
    lines = [`unreadable: ${e instanceof Error ? e.message : String(e)}`];
  }
  const ok = quickCheckOk(lines);
  store.appendEvent(CHECK_EVENT, {
    result: ok ? "ok" : "damaged",
    lines: lines.length,
  });
  if (ok) return "ok";
  openBlocker(store, {
    card: STORE_CHECK_CARD,
    project,
    cause: STORE_CHECK_CAUSE,
    detail: `PRAGMA quick_check of the live store file did not print ok (${lines.length} lines): ${lines.slice(0, 3).join(" | ")}`,
    remedy: { kind: "none" },
    check: { kind: "store-quick-check" },
  });
  return "damaged";
}
