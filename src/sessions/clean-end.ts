import { HQ_MACHINE } from "../core/config.ts";
import type { ExitReason, SessionRow, Store } from "../core/store.ts";
import { refOf } from "./ref.ts";
import { messageReaderOf, type SessionRunner } from "./runner.ts";

/**
 * The rows that ended after the normal end of their last turn, with the reason `ended`: an
 * Engineer, in this attempt, that made no handoff, whose newest transcript turn holds no tool
 * call. A transcript with no turn since the attempt began, one that stops at a tool call, or
 * one that cannot be read leaves the reason null, so the crash rule still sees it.
 */
export async function cleanEnds(
  rows: readonly SessionRow[],
  notes: ReadonlyMap<string, { readonly stoppedPower?: boolean }>,
  deps: CleanEndDeps,
): Promise<Map<string, ExitReason>> {
  const clean = new Map<string, ExitReason>();
  for (const row of rows) {
    if (notes.get(row.session_id)?.stoppedPower === true) continue;
    if (await endedCleanly(row, deps)) clean.set(row.session_id, "ended");
  }
  return clean;
}

type CleanEndDeps = {
  readonly store: Store;
  readonly runner: SessionRunner;
  readonly runnerFor?: ((machine: string) => SessionRunner) | undefined;
};

/** True for an Engineer with no handoff in this attempt whose newest turn holds no tool call. */
async function endedCleanly(row: SessionRow, deps: CleanEndDeps): Promise<boolean> {
  if (row.role !== "engineer" || row.card_id === null) return false;
  const handoff = deps.store.latestHandoff(row.card_id);
  if (
    handoff?.session_id === row.session_id &&
    handoff.attempt === deps.store.sessionAttempt(row.session_id)
  )
    return false;
  const runner = row.machine === HQ_MACHINE ? deps.runner : deps.runnerFor?.(row.machine);
  const reader = runner === undefined ? null : messageReaderOf(runner);
  if (reader === null) return false;
  const read = await reader.messages(refOf(row)).catch(() => null);
  if (read === null || !read.ok || read.value === null) return false;
  const last = read.value.reduce<(typeof read.value)[number] | null>(
    (a, m) => (a === null || m.at >= a.at ? m : a),
    null,
  );
  return (
    last !== null &&
    last.calls_tool === false &&
    last.prompted_after !== true &&
    last.at >= (row.resumed_at ?? row.started_at)
  );
}
