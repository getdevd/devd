import type { EventRow, Store } from "../core/store.ts";

/**
 * The link from a TL wake to the message `devd tell` stored for it, and whether the TL session
 * that is current now acked that message. For slot wakes, the receipt suppresses the same
 * card and kind until the message is 30 minutes old.
 */

/** What a wake asks the TL to do. A slot wake has one of the first four;. */
export type WakeKind = "blocked" | "resume" | "groom" | "ready";

/** The repeat interval of a slot wake. */
const WAKE_REPEAT_MS = 30 * 60_000;

/**
 * An acknowledged slot wake is delivered again after the repeat interval, but only once: the
 * second acknowledgement of the same card and kind in one TL session keeps the pair answered,
 * so a lead that waits on something else is not told the same thing every 30 minutes.
 */
const ACKED_REDELIVERIES = 1;

const QUEUED = /^queued (\d+)\b/m;

/** The message id in the stdout of `devd tell`, or null when it prints none. */
function queuedId(stdout: string): number | null {
  const m = QUEUED.exec(stdout);
  return m === null ? null : Number(m[1]);
}

/**
 * The `tlwake.sent` events of the project whose message is acked and was created at or after
 * the start of the newest `tl:<project>` session. A new TL session has not seen older wakes, so
 * they do not count for it. Only events from the session start on are read, and slot wakes
 * must be younger than the repeat interval.
 */
function answeredSent(store: Store, project: string, now: number): EventRow[] {
  const tl = store.newestSessionNamed(`tl:${project}`);
  if (tl === null) return [];
  const slot = `tlwake:${project}:`;
  const acked = store.eventsOfKind({ since: tl.started_at }, "tlwake.sent").filter((e) => {
    const key = e.data.key;
    if (typeof key !== "string" || !key.startsWith(slot)) return false;
    const id = e.data.message;
    if (typeof id !== "number") return false;
    const m = store.getMessage(id);
    return m !== null && m.acked_at !== null && m.created_at >= tl.started_at;
  });
  const spentPairs = new Map<string, number>();
  for (const e of acked) {
    const { kind, cards } = e.data;
    if (typeof kind !== "string" || !Array.isArray(cards)) continue;
    for (const c of cards) {
      const k = pairKey(String(c), kind);
      spentPairs.set(k, (spentPairs.get(k) ?? 0) + 1);
    }
  }
  return acked.filter((e) => {
    const m = store.getMessage(Number(e.data.message));
    return m !== null && (now - m.created_at < WAKE_REPEAT_MS || spent(e, spentPairs));
  });
}

/** True when the pair of the wake was acknowledged more than the redelivery bound allows. */
const spent = (e: EventRow, counts: Map<string, number>): boolean => {
  const { kind, cards } = e.data;
  return (
    typeof kind === "string" &&
    Array.isArray(cards) &&
    cards.some((c) => (counts.get(pairKey(String(c), kind)) ?? 0) > ACKED_REDELIVERIES)
  );
};

/** The cards of the project with the kinds the current TL session answered, as `card kind` keys. */
export function answeredPairs(store: Store, project: string, now: number): Set<string> {
  const out = new Set<string>();
  for (const e of answeredSent(store, project, now)) {
    const { kind, cards } = e.data;
    if (typeof kind !== "string" || !Array.isArray(cards)) continue;
    for (const c of cards) if (typeof c === "string") out.add(pairKey(c, kind));
  }
  return out;
}

export const pairKey = (card: string, kind: string): string => `${card} ${kind}`;

/** Appends `tlwake.sent` for a wake whose tell printed a message id; nothing when it printed none. */
export function recordSent(
  store: Store,
  sent: { key: string; attempt: string; stdout: string; kind: WakeKind; cards: readonly string[] },
): void {
  const { key, attempt, stdout, kind, cards } = sent;
  const message = queuedId(stdout);
  if (message === null) return;
  store.appendEvent("tlwake.sent", { key, attempt, message, kind, cards: [...cards] });
}
