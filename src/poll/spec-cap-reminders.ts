import type { Clock } from "../core/clock.ts";
import type { Store } from "../core/store.ts";

const FIRST_MS = 10 * 60_000;
const REPEAT_MS = 30 * 60_000;

/** Store one digest and each due notice's cadence together; return only its committed ID. */
export function specCapReminders(store: Store, clock: Clock): number[] {
  try {
    return store.atomicallyNow(() => {
      const seen = new Set<number>();
      const decisions = store.specDecisionKeys();
      const notices = store.eventsOfKind("spec.cap-noticed").flatMap((notice) => {
        const card = notice.data.card;
        const message = notice.data.message;
        if (
          typeof card !== "string" ||
          typeof message !== "number" ||
          !Number.isSafeInteger(message)
        )
          return [];
        return [{ card, message, at: notice.at }];
      });
      const due = notices.filter((notice) => {
        const { card, message } = notice;
        if (store.getMessage(message) === null || clock.now() - notice.at < FIRST_MS) return false;
        if (decisions.has(JSON.stringify([card, message]))) return false;
        const last = store.eventWhere("spec.cap-reminded", { notice: message }, "newest");
        if (last !== null && clock.now() - last.at < REPEAT_MS) return false;
        if (seen.has(message)) return false;
        seen.add(message);
        return true;
      });
      if (due.length === 0) return [];
      const recent = [...due]
        .sort((a, b) => b.message - a.message)
        .slice(0, 5)
        .map((notice) => notice.message)
        .join(", ");
      const id = store.supersedeDigest(
        "em",
        "specification caps:",
        `specification caps: ${due.length} notices need a decision. Recent notice IDs: ${recent}. Full originals (filter IDs before display): devd messages em --json`,
        "spec-cap-digest",
      );
      for (const notice of due)
        store.appendEvent("spec.cap-reminded", {
          card: notice.card,
          notice: notice.message,
          message: id,
        });
      return [id];
    });
  } catch {
    // Digest and cadence are rolled back together; the next poll retries the batch.
    return [];
  }
}
