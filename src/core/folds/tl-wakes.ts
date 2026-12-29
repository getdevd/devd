import {
  arrayOf,
  type Check,
  decodeWith,
  type FoldDef,
  isBoolean,
  isNumber,
  isString,
  mapOf,
  record,
} from "../fold-state.parser.ts";

/** A wake act the groom count may hold: its `attempt`, time, and whether it groomed. */
type WakeAct = readonly [attempt: unknown, at: number, groom: boolean];

/**
 * The newest act of one exact key, its id and time, and the id of a failure of the key after
 * it; 0 for none (ids start at 1). A failure before the newest act of its key never comes
 * after the newest act under any prefix that holds the key, so it is not kept.
 */
type WakeLast = [actId: number, actAt: number, failedAfter: number];

export type TlWakesState = {
  /** By exact key less its `tlwake:` start. */
  readonly last: Map<string, WakeLast>;
  /** The greatest row time applied, and the row time of the last prune of `acts`. */
  readonly times: [newest: number, pruned: number];
  /**
   * By exact key less its `tlwake:` start, the acts no failure has undone, oldest first: the
   * acts list of the groom count, less the acts that cannot change it (see `step`). A key
   * with no such act has no entry.
   */
  readonly acts: Map<string, WakeAct[]>;
};

export const WAKE_PREFIX = "tlwake:";

/** The age after which an act no longer counts as a Backlog wake. */
const GROOM_WINDOW_MS = 60 * 60_000;
/** The least row time between two prunes of `acts`. */
const PRUNE_EVERY_MS = 60_000;

/**
 * Drops each attempt of a key whose kept acts are all older than the groom window at the
 * newest row time. A read's `now` is never before the time of a row the store already holds
 * (one clock stamps both), so such an act never counts again; a failure that would undo it
 * leaves the count as it is, and acts above it stay in their order.
 */
function prune(s: TlWakesState): void {
  const [newest] = s.times;
  for (const [k, acts] of s.acts) {
    const live = new Set<unknown>();
    for (const [attempt, at] of acts) if (newest - at < GROOM_WINDOW_MS) live.add(attempt);
    const kept = acts.filter(([attempt]) => live.has(attempt));
    if (kept.length === 0) s.acts.delete(k);
    else if (kept.length < acts.length) s.acts.set(k, kept);
  }
  s.times[1] = newest;
}

/** The time of a wake row: its `at` field, else the row time. */
const timeOf = (e: { at: number; data: Readonly<Record<string, unknown>> }): number =>
  typeof e.data.at === "number" ? e.data.at : e.at;

const isAct: Check<WakeAct> = (v): v is WakeAct =>
  Array.isArray(v) && v.length === 3 && isNumber(v[1]) && isBoolean(v[2]);
const isLast: Check<WakeLast> = (v): v is WakeLast =>
  Array.isArray(v) && v.length === 3 && v.every(isNumber);
const isState = record<TlWakesState>({
  last: mapOf(isString, isLast),
  times: (v): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every(isNumber),
  acts: mapOf(isString, arrayOf(isAct)),
});

/**
 * The `tick.act` and `tlwake.failed` rows with a `tlwake:` key, by exact key. The `attempt`
 * of the newest act is not kept: no read uses it, and with one key per wake it would double
 * the state.
 */
export const tlWakesFold: FoldDef<TlWakesState> = {
  name: "tl-wakes",
  version: 1,
  kinds: ["tick.act", "tlwake.failed"],
  init: () => ({ last: new Map(), times: [0, 0], acts: new Map() }),
  step(s, e) {
    if (e.at > s.times[0]) s.times[0] = e.at;
    if (s.times[0] - s.times[1] >= PRUNE_EVERY_MS) prune(s);
    const key = e.data.key;
    if (typeof key !== "string" || !key.startsWith(WAKE_PREFIX)) return;
    const k = key.slice(WAKE_PREFIX.length);
    const acts = s.acts.get(k) ?? [];
    if (e.kind === "tick.act") {
      const at = timeOf(e);
      const groom = e.data.groom === true;
      // A failure undoes the newest act of its attempt. A non-grooming act with no kept act of
      // its attempt below it is the oldest of its attempt for good: undoing it, or a failure
      // that finds no act, leaves the count as it is. It is not kept, so the list stays small
      // when each act has its own attempt.
      // An act already out of the groom window, with no act of its attempt in it, would make
      // a stack of acts that never count again, which `prune` drops: it is not kept either.
      const live = (t: number) => s.times[0] - t < GROOM_WINDOW_MS;
      const mine = acts.filter((x) => x[0] === e.data.attempt);
      const counts = live(at) || mine.some((x) => live(x[1]));
      if ((groom || mine.length > 0) && counts) {
        acts.push([e.data.attempt, at, groom]);
        s.acts.set(k, acts);
      }
      s.last.set(k, [e.id, at, 0]);
      return;
    }
    // A failure undoes the wake attempt it names, grooming or not, and no other.
    const undone = acts.findLastIndex((x) => x[0] === e.data.attempt);
    if (undone >= 0) acts.splice(undone, 1);
    if (acts.length === 0) s.acts.delete(k);
    const [actId, actAt] = s.last.get(k) ?? [0, 0];
    s.last.set(k, [actId, actAt, e.id]);
  },
  encode: (s) => s,
  decode: decodeWith("tl-wakes", isState),
};
