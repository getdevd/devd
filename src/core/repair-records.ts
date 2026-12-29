import type { Store } from "./store.ts";

/** The event that records the repair card of a repo: filed, or joined by a new red check. */
export const REPAIR_EVENT = "red-main.repair";
/** The event that ends the record of a repair card: main passes every check of it. */
export const REPAIR_ENDED_EVENT = "red-main.repair-ended";

/** The open repair card of one repo of one project, as the newest record holds it. */
export type OpenRepair = {
  readonly project: string;
  readonly repo: string;
  /** The tracker id of the card. */
  readonly card: string;
  /** The stored key of the card: its tracker id with the namespace of the connection. */
  readonly key: string;
  /** Every check the card holds, in the order they joined. */
  readonly checks: readonly string[];
  /** The red commit of the first check. */
  readonly commit: string;
};

/** The checks of a record: one name per line. */
const splitChecks = (text: unknown): string[] =>
  typeof text === "string" ? text.split("\n").filter((c) => c !== "") : [];

/**
 * The open repair cards: for each (project, repo) the newest `red-main.repair` record, unless a
 * `red-main.repair-ended` record of the same pair comes after it. A later check that joins the
 * card writes a newer record, which opens it again.
 */
export function openRepairs(store: Store, project?: string): OpenRepair[] {
  const newest = new Map<string, OpenRepair | null>();
  for (const e of store.eventsOfKind(REPAIR_EVENT, REPAIR_ENDED_EVENT)) {
    const { project: p, repo, card } = e.data;
    if (typeof p !== "string" || typeof repo !== "string" || typeof card !== "string") continue;
    const key = `${p}\n${repo}`;
    if (e.kind === REPAIR_ENDED_EVENT) {
      if (newest.get(key)?.card === card) newest.set(key, null);
    } else {
      newest.set(key, recordOf(e.data, p, repo, card));
    }
  }
  const open: OpenRepair[] = [];
  for (const v of newest.values())
    if (v !== null && (project === undefined || v.project === project)) open.push(v);
  return open;
}

/** The repair record that one `red-main.repair` event holds. */
function recordOf(
  data: Readonly<Record<string, unknown>>,
  project: string,
  repo: string,
  card: string,
): OpenRepair {
  return {
    project,
    repo,
    card,
    key: typeof data.card_key === "string" && data.card_key !== "" ? data.card_key : card,
    checks: splitChecks(data.checks),
    commit: typeof data.commit === "string" ? data.commit : "",
  };
}

/** The stored key of the open repair card of a repo of any project, or null. */
export function repairCardOf(store: Store, repo: string): string | null {
  return openRepairs(store).find((r) => r.repo === repo)?.key ?? null;
}

/** True when the stored key `card` is the open repair card of `repo`: the namespace must match. */
export function isRepairOf(store: Store, repo: string, card: string): boolean {
  return openRepairs(store).some((r) => r.repo === repo && r.key === card);
}
