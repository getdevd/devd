import type { Store } from "./store.ts";

/** What an alarm is about and the state it reports; the pair of `kind` and `subject` has one state at a time. */
export type AlarmKey = {
  /** The alarm kind, such as `ready-low`. */
  readonly kind: string;
  /** What the alarm is about: a project, a machine, a session or a finding key. */
  readonly subject: string;
  /** The state of the subject; an equal state is not sent again, at any age. */
  readonly state: string;
};

/** The message an alarm stores, with every field the site sets. */
export type AlarmMessage = Parameters<Store["addDevdMessage"]>[0];

const EVENT = "alarm.state";

/** The `key` field of the event of a kind and subject: the field an index serves, so a read is one seek. */
const keyOf = (kind: string, subject: string): string => `${kind}\u0000${subject}`;

/**
 * The one way devd's code sends an alarm. In one transaction it reads the newest `alarm.state`
 * event of the kind and subject. When its state equals `state` it stores nothing and returns
 * null. Otherwise it stores the message and one `alarm.state` event that holds the message id,
 * and returns the id. No clock is read: age never causes a send. A failed write of the message
 * writes no event, so the next pass sends it.
 */
export function sendAlarm(store: Store, key: AlarmKey, message: AlarmMessage): number | null {
  return store.atomicallyNow(() => {
    if (alarmHolds(store, key)) return null;
    // A new state is a new message: the store's fold of a repeated text never applies.
    const id = store.addDevdMessage({ ...message, keepRepeat: true });
    store.appendEvent(EVENT, {
      key: keyOf(key.kind, key.subject),
      kind: key.kind,
      subject: key.subject,
      state: key.state,
      message: id,
    });
    return id;
  });
}

/**
 * Ends the state of the kind and subject, so the next occurrence is a new state. It stores no
 * message, and no event when the newest event of the pair is already a cleared one or none.
 */
export function clearAlarm(store: Store, kind: string, subject: string): void {
  store.atomicallyNow(() => {
    const newest = store.eventWhere(EVENT, { key: keyOf(kind, subject) }, "newest");
    if (newest === null || newest.data.cleared === true) return;
    store.appendEvent(EVENT, { key: keyOf(kind, subject), kind, subject, cleared: true });
  });
}

/** True when the newest event of the kind and subject holds this state, so a send now stores nothing. */
export function alarmHolds(store: Store, key: AlarmKey): boolean {
  const newest = store.eventWhere(EVENT, { key: keyOf(key.kind, key.subject) }, "newest");
  return newest !== null && newest.data.cleared !== true && newest.data.state === key.state;
}

/** The state of the newest event of the kind and subject, or null when none holds one (never sent, or cleared). */
export function alarmState(store: Store, kind: string, subject: string): string | null {
  const newest = store.eventWhere(EVENT, { key: keyOf(kind, subject) }, "newest");
  if (newest === null || newest.data.cleared === true) return null;
  return typeof newest.data.state === "string" ? newest.data.state : null;
}
