import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { EventRow, Store } from "../core/store.ts";

/** A process: its id and, where the system gives it, the start time that tells ids apart. */
export type Proc = { readonly pid: number; readonly started: string | null };

/** Whether a process still runs. A seam, so a test can say which processes live. */
export type Alive = (p: Proc) => boolean;

/** The start time of a process in clock ticks since boot (Linux), or null when unknown. */
export function startOf(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

/** The process of this program. */
export const selfProc = (): Proc => ({ pid: process.pid, started: startOf(process.pid) });

/** True while the process runs and, when its start time is known, it is the same process. */
export const processAlive: Alive = ({ pid, started }) => {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
  const now = startOf(pid);
  return started === null || now === null || now === started;
};

/** The owner of a queued period has been replaced; its writes are refused. */
export class Superseded extends Error {
  constructor(period: string) {
    super(`the claim of the retro solve for ${period} is no longer this owner's`);
  }
}

const CLAIM = "retro.solve-claim";
const CHILD = "retro.solve-child";
const RELEASE = "retro.solve-release";
const DONE = "retro.solve-done";

type Claim = { readonly id: number; readonly token: string; readonly owner: Proc };

const procOf = (e: EventRow): Proc => ({
  pid: typeof e.data.pid === "number" ? e.data.pid : -1,
  started: typeof e.data.started === "string" ? e.data.started : null,
});

/** The newest claim of a period that is neither released nor done; null when it has none. */
export function activeClaim(store: Store, period: string): Claim | null {
  if (store.eventExists(DONE, { period })) return null;
  const claim = store.eventWhere(CLAIM, { period }, "newest");
  if (claim === null || typeof claim.data.token !== "string") return null;
  const token = claim.data.token;
  if (store.eventExists(RELEASE, { period, token })) return null;
  const child = store.eventWhere(CHILD, { period, token }, "newest");
  return { id: claim.id, token, owner: procOf(child ?? claim) };
}

/** The periods that are queued and not done, oldest first. */
export function pendingPeriods(store: Store): string[] {
  return store
    .eventsOfKind("retro.solve-queued")
    .map((e) => String(e.data.period))
    .filter((p) => !store.eventExists(DONE, { period: p }));
}

/**
 * Claims a period for `owner` in one write transaction: refused while a claim of a live owner
 * stands. A claim of an owner that is confirmed dead is released and replaced. Time alone never
 * displaces a live owner. Every claimant, a poll or a direct command, goes through this call.
 */
export type Claimed =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly why: string };

export function claimPeriod(store: Store, period: string, owner: Proc, alive: Alive): Claimed {
  return store.atomicallyNow(() => {
    if (!store.eventExists("retro.solve-queued", { period }))
      return { ok: false, why: `${period} is not queued` };
    if (store.eventExists(DONE, { period })) return { ok: false, why: `${period} is done` };
    const held = activeClaim(store, period);
    if (held !== null) {
      if (alive(held.owner)) return { ok: false, why: `${period} is claimed` };
      store.appendEvent(RELEASE, { period, token: held.token, why: "owner process is gone" });
    }
    const token = randomUUID();
    store.appendEvent(CLAIM, { period, token, pid: owner.pid, started: owner.started });
    return { ok: true, token };
  });
}

/** Records the child process that now holds the claim; false when the claim is not `token`'s. */
export function attachChild(store: Store, period: string, token: string, child: Proc): boolean {
  return store.atomicallyNow(() => {
    if (activeClaim(store, period)?.token !== token) return false;
    store.appendEvent(CHILD, { period, token, pid: child.pid, started: child.started });
    return true;
  });
}

/** Releases a claim of `token`, as after a failed spawn; a claim that is not `token`'s stays. */
export function releaseClaim(store: Store, period: string, token: string, why: string): void {
  store.atomicallyNow(() => {
    if (activeClaim(store, period)?.token === token)
      store.appendEvent(RELEASE, { period, token, why });
  });
}

/**
 * Runs `write` in one write transaction that first checks the claim is still `token`'s, so a
 * superseded owner stores nothing. Throws `Superseded` when it is not.
 */
export function ownedWrite<T>(store: Store, period: string, token: string, write: () => T): T {
  return store.atomicallyNow(() => {
    if (activeClaim(store, period)?.token !== token) throw new Superseded(period);
    return write();
  });
}

/** Stores `retro.solve-done` for a period, as an owned write. */
export function finishPeriod(store: Store, period: string, token: string, how: string): void {
  ownedWrite(store, period, token, () => store.appendEvent(DONE, { period, token, how }));
}
