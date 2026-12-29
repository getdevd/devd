import type { Config } from "../core/config.ts";
import type { MessageRow, SessionRow, Store } from "../core/store.ts";
import { pointsToPane } from "../sessions/lifecycle.ts";
import { ownedBy } from "../sessions/target.ts";
import { isSettled } from "../sessions/wake.ts";
import { isFixtureMessage } from "./blocker.ts";
import { dueFor } from "./message-wake.ts";

/**
 * The messages of a standing session that can start a turn: every pending `ask` or `message`
 * that is not settled and points to its pane, and, of those, the ones that are due now.
 * `pending` is the full list, for output and counts only.
 */
export function dueMail(
  store: Store,
  row: SessionRow,
  config: Partial<Config>,
  now: number,
): { pending: MessageRow[]; mail: MessageRow[]; due: MessageRow[] } {
  const pending = store.pendingMessages(ownedBy(row));
  const mail = pending.filter(
    (m) =>
      (m.type === "ask" || m.type === "message") &&
      !isSettled(row, m, store) &&
      !isFixtureMessage(store, m) &&
      pointsToPane(row, m, store.operatorOn),
  );
  return { pending, mail, due: dueFor(row, mail, config, now) };
}
