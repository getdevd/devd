import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Store } from "../../src/core/store.ts";
import { type HqWorld, SID } from "./hq-world.ts";

/** The session id `seedVerifier` writes by default. */
export const VERIFIER_SESSION = "00000000-0000-4000-8000-0000000000b1";

/** The first landing and the `verify.started` event bound to `session`, for a verifier of `card`. */
export function seedStart(store: Store, card: string, commit: string, session: string): void {
  if (store.newestLanding(card) === null)
    store.appendEvent("card.landed", { card, connection: "c", seq: 1, commit, repos: [] });
  const seq = store.newestLanding(card)?.seq ?? 1;
  store.appendEvent("verify.started", { card, commit, round: 1, seq, session });
}

/**
 * Writes what a started verifier leaves in the store: its running session, the card's
 * first landing at `commit`, and the `verify.started` event bound to that session.
 */
export function seedVerifier(
  store: Store,
  card: string,
  commit: string,
  session = VERIFIER_SESSION,
): void {
  store.insertSession({
    session_id: session,
    name: `ver:${card}:${session.slice(-2)}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "v",
    cwd: "/w",
    status: "running",
    started_at: 2,
    verifier: true,
  });
  seedStart(store, card, commit, session);
}

/**
 * Makes the fixture's own session (`SID`, the caller of a worker call) the verifier of `card`,
 * started for its first landing at `commit`.
 */
export function makeCallerVerifier(world: HqWorld, card: string, commit: string): void {
  const db = new Database(join(world.home, ".devd", "devd.db"));
  try {
    db.query("UPDATE sessions SET verifier = 1, card_id = $card WHERE session_id = $id").run({
      card,
      id: SID,
    });
  } finally {
    db.close();
  }
  world.store((s) => seedStart(s, card, commit, SID));
}
