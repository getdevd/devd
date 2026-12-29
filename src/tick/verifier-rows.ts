import { ADDED, removeResource, resourceUsers } from "../core/gap.ts";
import type { TickCtx } from "./pass.ts";

/**
 * Ends the resource rows that a finished verifier session added and nothing names. A row
 * another session added, or a row that a gap, an owner need or a stored cause names, stays.
 */
export function endVerifierRows(ctx: Pick<TickCtx, "store">): void {
  const { store } = ctx;
  // The newest add of each row decides which session owns it.
  const adders = new Map<
    string,
    { project: string; kind: string; name: string; session: string }
  >();
  for (const e of store.eventsOfKind(ADDED)) {
    const { project, kind, name, session } = e.data;
    if (
      typeof project === "string" &&
      typeof kind === "string" &&
      typeof name === "string" &&
      typeof session === "string"
    )
      adders.set(`${project}\n${kind}\n${name}`, { project, kind, name, session });
  }
  if (adders.size === 0) return;
  const listed = new Set(store.allGapResources().map((r) => `${r.project}\n${r.kind}\n${r.name}`));
  for (const [key, a] of adders) {
    if (!listed.has(key)) continue;
    const row = store.getSession(a.session);
    if (row === null || row.verifier !== true || row.status !== "gone") continue;
    store.atomicallyNow(() => {
      if (resourceUsers(store, a).length === 0)
        removeResource(store, a, a.session, "session ended");
    });
  }
}
