import { PENDING_ROW_RUNTIME, type SessionRow, type Store } from "../core/store.ts";
import type { SessionRef } from "./runner.ts";

export function sessionAddress(row: SessionRow): string {
  return `${row.machine}/${row.name}`;
}

export function usesCodexSession(row: SessionRow): boolean {
  return (row.launch_runner ?? row.runtime) === "codex";
}

/** The coordinator reserved a slot, but the worker has not confirmed its start. */
export function isPendingRemoteStart(row: SessionRow): boolean {
  return row.runtime === "remote" && row.handle === "pending";
}

/** A row that ended before any Engineer launched: gone, and still the reserved handle. */
export function neverLaunched(row: Pick<SessionRow, "status" | "handle">): boolean {
  return row.status === "gone" && row.handle === "pending";
}

/** How long a local launch may hold its `pending` row before readers treat it like any other. */
export const LAUNCH_GRACE_MS = 5 * 60_000;

/**
 * A local row reserved before its launch is recorded. Its launch fills in the row or removes
 * it, so no reader ends it while the launch is younger than `LAUNCH_GRACE_MS`.
 */
export function isStartingLocally(row: SessionRow, now: number): boolean {
  return row.runtime === PENDING_ROW_RUNTIME && now - row.started_at < LAUNCH_GRACE_MS;
}

export function refOf(row: SessionRow): SessionRef {
  return {
    sessionId: row.session_id,
    ...(row.conversation_id === undefined ? {} : { conversationId: row.conversation_id }),
    ...(row.native_session_id === undefined ? {} : { nativeSessionId: row.native_session_id }),
    ...(row.launch_runner === undefined ? {} : { launchRunner: row.launch_runner }),
    name: row.name,
    runtime: row.runtime,
    handle: row.handle,
  };
}

/** `refOf` plus the start time a `status` call needs for its start grace. */
export function statusRefOf(row: SessionRow): SessionRef {
  return { ...refOf(row), startedAtMs: row.resumed_at ?? row.started_at };
}

/** The strict reader also binds process evidence to the current launch's existing hash. */
export function probeRefOf(row: SessionRow, store: Pick<Store, "sessionSecretHash">): SessionRef {
  const hash = store.sessionSecretHash(row.session_id);
  return {
    ...statusRefOf(row),
    ...(hash === null ? {} : { attemptHash: hash }),
  };
}

/** Compare a local probe with the current row; a resume cannot reuse an old probe. */
export function currentProbe(
  store: Pick<Store, "getSession" | "sessionSecretHash">,
  ref: SessionRef,
  machine = "hq",
): boolean {
  const row = store.getSession(ref.sessionId);
  return (
    row !== null &&
    row.machine === machine &&
    (row.status === "running" || row.status === "waiting-in-hook") &&
    row.name === ref.name &&
    row.runtime === ref.runtime &&
    row.launch_runner === ref.launchRunner &&
    row.native_session_id === ref.nativeSessionId &&
    row.handle === ref.handle &&
    (row.resumed_at ?? row.started_at) === ref.startedAtMs &&
    ref.attemptHash !== undefined &&
    store.sessionSecretHash(ref.sessionId) === ref.attemptHash
  );
}
