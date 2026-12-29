import type { Config } from "../core/config.ts";
import { chiefAlone } from "../core/stand-in.ts";
import type { Store } from "../core/store.ts";
import type { IncidentState } from "../poll/cos-handoff.ts";

/** The passes in a row that an unreachable HQ, or a gone ops session, must last. */
const INCIDENT_PASSES = 2;

/** The polls in a row that fail to open the store before it is an incident. */
const OUTAGE_POLLS = 2;

type Incident = {
  readonly name: string;
  /** The text of the owner item, in plain words. */
  readonly text: string;
  /** Whether the condition holds now, from the facts of this pass. */
  readonly holds: (f: Facts) => boolean;
  /** True once the condition has lasted long enough, from its state and the facts of this pass. */
  readonly ripe: (s: IncidentState, now: number, f: Facts) => boolean;
};

/** What a pass read from the store and the tracker. */
export type Facts = {
  /** False when a tracker could not be read in this pass. */
  readonly reachable: boolean;
  /** The polls in a row that could not open the store before this one (the outage file). */
  readonly outagePolls: number;
  /** True when the operator split is on and the newest ops session is gone. */
  readonly opsGone: boolean;
};

/**
 * The incidents that devd detects and contains in code. Each one is an event and an owner item
 * for the chief of staff, who reads it in the next digest; none types into its pane. The list is
 * exactly these two; a new entry needs a code change. A landing, a failed check and a stuck
 * card are not here.
 */
export const COS_INCIDENTS: readonly Incident[] = [
  {
    name: "hq-unreachable",
    text: "The tracker was unreachable on two passes in a row, or the HQ store failed to open on two polls in a row. Cards do not move while this lasts.",
    holds: (f) => !f.reachable || f.outagePolls >= OUTAGE_POLLS,
    ripe: (s, _now, f) => s.passes >= INCIDENT_PASSES || f.outagePolls >= OUTAGE_POLLS,
  },
  {
    name: "ops-gone",
    text: "The ops session is gone and was not restarted in two passes. Nothing runs the machines or the cards until it is back.",
    holds: (f) => f.opsGone,
    ripe: (s) => s.passes >= INCIDENT_PASSES,
  },
];

/** The facts of this pass. `reachable` is what the caller saw of the tracker and the store. */
export function cosFacts(store: Store, config: Config, reachable: boolean, outagePolls = 0): Facts {
  const ops = store.listSessions().filter((r) => r.role === "operator");
  const newestOps = ops.at(-1);
  return {
    reachable,
    outagePolls,
    opsGone:
      !chiefAlone(config) &&
      store.operatorOn &&
      newestOps !== undefined &&
      newestOps.status === "gone",
  };
}

export type IncidentPass = {
  readonly state: Record<string, IncidentState>;
  /** The incidents that hold now, ripe or not. */
  readonly open: string[];
  /** The incidents that are ripe and were not raised inside `intervalMs`. */
  readonly raised: { readonly name: string; readonly text: string }[];
};

/** The state of an incident that no longer holds: only the time it was last raised is kept, and only for an interval. */
function cleared(before: IncidentState | undefined, now: number, intervalMs: number) {
  const raisedAt = before?.raised_at ?? null;
  return raisedAt !== null && now - raisedAt < intervalMs
    ? { since: now, passes: 0, raised_at: raisedAt }
    : null;
}

/** The state of an incident that holds now: a cleared one starts its count again. */
function counted(before: IncidentState | undefined, now: number): IncidentState {
  const fresh = before === undefined || before.passes === 0;
  return {
    since: fresh ? now : before.since,
    passes: (fresh ? 0 : before.passes) + 1,
    raised_at: before?.raised_at ?? null,
  };
}

/** Folds the facts of one pass into the state of each incident and picks the ones to raise. */
export function incidentPass(
  facts: Facts,
  previous: Readonly<Record<string, IncidentState>>,
  now: number,
  intervalMs: number,
): IncidentPass {
  const state: Record<string, IncidentState> = {};
  const open: string[] = [];
  const raised: { name: string; text: string }[] = [];
  for (const inc of COS_INCIDENTS) {
    const before = previous[inc.name];
    if (!inc.holds(facts)) {
      const kept = cleared(before, now, intervalMs);
      if (kept !== null) state[inc.name] = kept;
      continue;
    }
    const next = counted(before, now);
    open.push(inc.name);
    if (
      inc.ripe(next, now, facts) &&
      (next.raised_at === null || now - next.raised_at >= intervalMs)
    ) {
      next.raised_at = now;
      raised.push({ name: inc.name, text: inc.text });
    }
    state[inc.name] = next;
  }
  return { state, open, raised };
}

/** The open notices of each incident, by incident name, from the `tick.incident` events. */
function openNotices(store: Store): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const e of store.eventsOfKind("tick.incident")) {
    const { incident, message } = e.data;
    if (typeof incident !== "string" || typeof message !== "number") continue;
    const row = store.getMessage(message);
    if (row === null || row.closed_at != null) continue;
    out.set(incident, [...(out.get(incident) ?? []), message]);
  }
  return out;
}

/** The ids of every message that a pass raised for an incident, open or closed. */
export function incidentNoticeIds(store: Store): Set<number> {
  const ids = new Set<number>();
  for (const e of store.eventsOfKind("tick.incident"))
    if (typeof e.data.message === "number") ids.add(e.data.message);
  return ids;
}

/**
 * Closes every open notice of an incident that no longer holds, each with the reason `settled`,
 * and records one `tick.incident-cleared` event that names the incident and the closed notices.
 */
export function closeClearedIncidents(store: Store, holding: readonly string[], at: number): void {
  for (const [incident, ids] of openNotices(store)) {
    if (holding.includes(incident)) continue;
    store.atomically(() => {
      const closed = ids.filter((id) => typeof store.closeOwnerMessage(id, "settled") !== "string");
      store.appendEvent("tick.incident-cleared", { incident, at, messages: closed });
    });
  }
}

/**
 * Records each raised incident: one `tick.incident` event and one owner item (a decision) in the
 * inbox of the chief of staff, in one transaction. An incident that still has an open notice adds
 * no second one. Nothing is typed into any pane.
 */
export function recordIncidents(
  store: Store,
  raised: readonly { readonly name: string; readonly text: string }[],
  at: number,
): void {
  const open = openNotices(store);
  for (const r of raised) {
    if (open.has(r.name)) continue;
    store.atomically(() => {
      const message = store.addDevdMessage({
        kind: "owner-decisions-open",
        type: "message",
        from: "poll",
        to: "em",
        text: r.text,
        message_class: "owner-decision",
      });
      store.appendEvent("tick.incident", { incident: r.name, at, message });
    });
  }
}
