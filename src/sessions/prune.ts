import { existsSync, statSync } from "node:fs";
import type { Clock } from "../core/clock.ts";
import { ok } from "../core/result.ts";
import type { SessionRow, Store } from "../core/store.ts";
import type { GitRunner } from "../vcs/git.ts";
import { GONE_WINDOW_MS } from "./lifecycle.ts";
import { atRisk } from "./worktrees.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const PRUNE_AGE_MS = 7 * DAY_MS;

export type Prunable = { readonly ids: string[]; readonly olderThan: string };

/** The newest `started_at` of each group; a row older than it is not the newest. */
function newestStart(rows: readonly SessionRow[], key: (r: SessionRow) => string | null) {
  const newest = new Map<string, number>();
  for (const r of rows) {
    const k = key(r);
    if (k !== null) newest.set(k, Math.max(newest.get(k) ?? 0, r.started_at));
  }
  return newest;
}

/** Whether any recorded worktree of the card holds unsaved work, or cannot be read. */
async function hasUnsavedWork(store: Store, card: string, runner: GitRunner): Promise<boolean> {
  const dirTest = async (path: string) => ok(existsSync(path) && statSync(path).isDirectory());
  for (const row of store.listWorktrees()) {
    if (row.card_id !== card) continue;
    const risk = await atRisk(row, runner, dirTest);
    if (!risk.ok || risk.value.changes.length > 0 || risk.value.commits.length > 0) return true;
  }
  return false;
}

type Newest = { readonly byName: Map<string, number>; readonly byCard: Map<string, number> };

/** Whether a later row of the same name, or of the card's Engineer rows, exists. */
function isNewest(row: SessionRow, newest: Newest): boolean {
  if (row.started_at >= (newest.byName.get(row.name) ?? 0)) return true;
  if (row.role !== "engineer" || row.card_id === null) return false;
  return row.started_at >= (newest.byCard.get(row.card_id) ?? 0);
}

/** Whether a start, resume or exit time is too young to prune (7 days exactly is kept). */
function isYoung(store: Store, row: SessionRow, cutoff: number): boolean {
  if (row.started_at >= cutoff) return true;
  if (row.resumed_at !== null && row.resumed_at >= cutoff) return true;
  return store
    .sessionEvents(row.session_id)
    .some((e) => e.kind === "session.exit" && e.at >= cutoff);
}

/** Whether the reaper may still need the row: a recent outcome of its card. */
function inReaperWindow(store: Store, card: string, now: number): boolean {
  return store
    .cardEvents(card)
    .some(
      (e) => (e.kind === "card.done" || e.kind === "card.blocked") && now - e.at <= GONE_WINDOW_MS,
    );
}

/**
 * The gone session rows that no reader needs: older than 7 days by start, resume and exit,
 * not the newest of their name or of their card's Engineer rows, outside the reaper's
 * window, and with no unsaved work in the card's worktrees. Only reads; the caller passes
 * the result to `store.deleteSessions`.
 */
export async function pruneSessions(
  store: Store,
  clock: Clock,
  runner: GitRunner,
): Promise<Prunable> {
  const now = clock.now();
  const cutoff = now - PRUNE_AGE_MS;
  const rows = store.listSessions();
  const newest: Newest = {
    byName: newestStart(rows, (r) => r.name),
    byCard: newestStart(rows, (r) => (r.role === "engineer" ? r.card_id : null)),
  };
  const ids: string[] = [];
  const unsavedByCard = new Map<string, boolean>();
  for (const row of rows) {
    if (row.status !== "gone" || isNewest(row, newest) || isYoung(store, row, cutoff)) continue;
    if (row.card_id !== null) {
      if (inReaperWindow(store, row.card_id, now)) continue;
      let unsaved = unsavedByCard.get(row.card_id);
      if (unsaved === undefined) {
        unsaved = await hasUnsavedWork(store, row.card_id, runner);
        unsavedByCard.set(row.card_id, unsaved);
      }
      if (unsaved) continue;
    }
    ids.push(row.session_id);
  }
  return { ids, olderThan: new Date(cutoff).toISOString() };
}
