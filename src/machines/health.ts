import { closeOwnerNeed } from "../core/owner-need.ts";
import type { Store } from "../core/store.ts";

/** The event that holds the health state of a worker; one is stored when the state or reason changes. */
export const HEALTH_EVENT = "machine.health";
/** The event that records the start and the end of the one repair of a reason in an incident. */
export const REPAIR_EVENT = "machine.repair";

export type HealthState = "ok" | "repairing" | "broken";
export type HealthReason = "no-answer" | "old-version" | "disk-critical";

/** What the newest `machine.health` event of a worker says. */
export type Health = {
  readonly state: HealthState;
  readonly reason: HealthReason | null;
  /** The number of the incident: it grows by one each time the worker leaves `ok`. */
  readonly incident: number;
  /** When the first miss of a silent worker happened (ms); null for any other reason. */
  readonly since: number | null;
  /** The owner need of the incident, once added: an incident adds at most one. */
  readonly need: number | null;
};

const isState = (v: unknown): v is HealthState => v === "ok" || v === "repairing" || v === "broken";
const isReason = (v: unknown): v is HealthReason =>
  v === "no-answer" || v === "old-version" || v === "disk-critical";

/** The health of `machine`: its newest event, or `ok` when it has none. */
export function healthOf(store: Pick<Store, "eventWhere">, machine: string): Health {
  const data = store.eventWhere(HEALTH_EVENT, { machine }, "newest")?.data;
  const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
  const state = isState(data?.state) ? data.state : "ok";
  return {
    state,
    reason: state !== "ok" && isReason(data?.reason) ? data.reason : null,
    incident: num(data?.incident) ?? 0,
    since: num(data?.since),
    need: num(data?.need),
  };
}

/**
 * The workers of `machines` that are not `ok`, each with the text that a refusal gives:
 * the state and the reason. Placement, the free-slot count and the start of a verifier or a
 * tester read this; a session on its own machine does not.
 */
export function unhealthyMachines(
  store: Pick<Store, "eventWhere">,
  machines: Iterable<string>,
): ReadonlyMap<string, string> {
  const held = new Map<string, string>();
  for (const alias of machines) {
    const h = healthOf(store, alias);
    if (h.state !== "ok") held.set(alias, `${h.state} (${h.reason ?? "unknown"})`);
    else if (loginLost(store, alias)) held.set(alias, LOGGED_OUT);
  }
  return held;
}

/** The text of a refusal for a worker whose Claude login ended. */
export const LOGGED_OUT = "logged out";

/** True when the newest login record of `machine` is `login.flag`, not `login.clear`. */
export function loginLost(store: Pick<Store, "eventWhere">, machine: string): boolean {
  const flag = store.eventWhere("login.flag", { machine }, "newest");
  if (flag === null) return false;
  const clear = store.eventWhere("login.clear", { machine }, "newest");
  return clear === null || clear.id < flag.id;
}

/**
 * Stores the login state of `machine`. A missing login on a machine that has no flag stores
 * the flag and the one message to the owner; a good login on a flagged machine stores the
 * clear. Anything else stores nothing, so one outage tells the owner once.
 */
export function recordLogin(
  store: Pick<Store, "eventWhere" | "addMessageWithEvent" | "appendEvent">,
  machine: string,
  loggedIn: boolean,
): void {
  const flagged = loginLost(store, machine);
  if (!loggedIn && !flagged) {
    store.addMessageWithEvent(
      {
        kind: "login-missing",
        type: "message",
        from: "poll",
        to: "owner",
        text: `devd login: Claude login missing on ${machine}: run claude auth login there`,
      },
      { kind: "login.flag", data: { machine } },
    );
  } else if (loggedIn && flagged) {
    store.appendEvent("login.clear", { machine });
  }
}

/** The most recent repair record of one reason in one incident, by phase. */
export type RepairRecord = {
  readonly start: { readonly at: number } | null;
  /** True once the command claimed the run: no second run of this repair starts. */
  readonly claimed: boolean;
  readonly end: {
    readonly id: number;
    readonly at: number;
    readonly ok: boolean;
    readonly stillCritical: boolean | null;
  } | null;
};

/** The start and the end of the repair that `machine` had for `reason` in `incident`. */
export function repairOf(
  store: Pick<Store, "eventsOfKind">,
  machine: string,
  incident: number,
  reason: HealthReason,
): RepairRecord {
  let start: RepairRecord["start"] = null;
  let end: RepairRecord["end"] = null;
  let claimed = false;
  for (const e of store.eventsOfKind(REPAIR_EVENT)) {
    const d = e.data;
    if (d.machine !== machine || d.incident !== incident || d.reason !== reason) continue;
    if (d.phase === "start") start ??= { at: e.at };
    if (d.phase === "run") claimed = true;
    if (d.phase === "end")
      end ??= {
        id: e.id,
        at: e.at,
        ok: d.ok === true,
        stillCritical: typeof d.still_critical === "boolean" ? d.still_critical : null,
      };
  }
  return { start, claimed, end };
}

/**
 * Stores the end of the incident of `machine`: the state `ok` for the same incident number, so
 * the next incident gets the next number. Closes the owner need of the incident, if one was
 * added and is still open. Nothing happens when the worker is `ok` already.
 */
export function endIncident(store: Store, machine: string, why: string): void {
  const h = healthOf(store, machine);
  if (h.state === "ok") return;
  store.atomicallyNow(() => {
    store.appendEvent(HEALTH_EVENT, {
      machine,
      state: "ok",
      reason: null,
      incident: h.incident,
      since: null,
      need: null,
    });
    if (h.need !== null) closeOwnerNeed(store, h.need, "devd", `${machine}: ${why}`);
  });
}
