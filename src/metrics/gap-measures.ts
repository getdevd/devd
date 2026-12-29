import { canonicalResource, gapMerges, type Merges } from "../core/gap.ts";
import type { EventRow, Store } from "../core/store.ts";

const DAY_MS = 86_400_000;
const FIX_MIN_DAYS = 14;
const FIX_MAX_DAYS = 28;
const REOPEN_DAYS = 14;

/** The three target measures of the slow loop, as numbers. */
export type GapMeasures = {
  readonly days: number;
  /** `owner_need.added` events in the window. */
  readonly requests: number;
  /** Requests whose cause already blocked another open card, with no gap report yet. */
  readonly duplicates: number;
  /** Requests of the window that cannot be judged: they carry no card or no cause. */
  readonly skipped: number;
  /** Fixes that landed 14 to 28 days ago, and how many of them reopened within 14 days. */
  readonly landed: number;
  readonly reopened: number;
  /** Gaps and findings that reached each step of the path from a report to a landed fix. */
  readonly steps: {
    readonly reported: number;
    readonly answered: number;
    readonly yes: number;
    readonly fixCards: number;
    readonly landed: number;
  };
};

type Filed = {
  readonly id: number;
  readonly at: number;
  readonly card: string;
  readonly key: string;
};

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** A request as filed, with its cause after the merges; null when it has no card or no cause. */
function filed(merges: Merges, e: EventRow): Filed | null {
  const card = str(e.data.card);
  const kind = str(e.data.kind);
  const resource = str(e.data.resource);
  if (card === null || kind === null || resource === null) return null;
  const project = str(e.data.project) ?? "";
  const key = `${project}\n${kind}\n${canonicalResource(merges, project, kind, resource)}`;
  return { id: e.id, at: e.at, card, key };
}

/**
 * The measures of the last `days` days at `now`, computed from stored events with the merges
 * applied. A request counts as a duplicate when, at its filing time, another card had a request
 * of the same cause that no `owner_need.met`, `owner_need.closed` or move to Done had ended, and
 * the gap of that cause had no report. Only events before the filing count, so closing a card
 * later does not remove it.
 */
export function gapMeasures(store: Store, now: number, days: number): GapMeasures {
  const merges = gapMerges(store);
  const events = store.eventsOfKind("owner_need.added", "owner_need.met", "owner_need.closed");
  const moves = store.eventsOfKind("card.moved").filter((e) => e.data.state === "done");
  const endedAt = new Map<number, number>();
  for (const e of events)
    if (e.kind !== "owner_need.added" && typeof e.data.need === "number")
      endedAt.set(e.data.need, Math.min(endedAt.get(e.data.need) ?? e.at, e.at));
  const doneAt = new Map<string, number[]>();
  for (const e of moves)
    if (typeof e.data.card === "string")
      doneAt.set(e.data.card, [...(doneAt.get(e.data.card) ?? []), e.at]);
  const all = events
    .filter((e) => e.kind === "owner_need.added")
    .map((e) => ({ event: e, need: filed(merges, e) }));
  const gaps = store.listGaps();
  const reports = store
    .gapChanges()
    .filter((c) => c.change === "report")
    .flatMap((c) => {
      const g = gaps.find((x) => x.id === c.gap_id);
      return g === undefined
        ? []
        : [
            {
              key: `${g.project}\n${g.cause_kind}\n${canonicalResource(merges, g.project, g.cause_kind, g.resource)}`,
              at: c.at,
            },
          ];
    });
  const open = (other: Filed, at: number): boolean =>
    other.at < at &&
    (endedAt.get(other.id) ?? Number.POSITIVE_INFINITY) >= at &&
    !(doneAt.get(other.card) ?? []).some((t) => t < at);
  const from = now - days * DAY_MS;
  const inWindow = all.filter((a) => a.event.at >= from && a.event.at <= now);
  let duplicates = 0;
  let skipped = 0;
  for (const { need } of inWindow) {
    if (need === null) {
      skipped++;
      continue;
    }
    const reported = reports.some((r) => r.key === need.key && r.at < need.at);
    const dup = all.some(
      (o) =>
        o.need !== null &&
        o.need.key === need.key &&
        o.need.card !== need.card &&
        open(o.need, need.at),
    );
    if (dup && !reported) duplicates++;
  }
  const { landed, reopened } = fixes(store, now);
  const changes = store.gapChanges();
  const count = (pick: (c: (typeof changes)[number]) => boolean): number =>
    new Set(changes.filter(pick).map((c) => c.gap_id)).size;
  const steps = {
    reported: count((c) => c.change === "report"),
    answered: count((c) => c.change === "answer"),
    yes: count((c) => c.change === "answer" && c.detail.answer === "approve"),
    fixCards: count((c) => c.change === "fix-card"),
    landed: count((c) => c.change === "check" && c.detail.result === "fix-landed"),
  };
  return { days, requests: inWindow.length, duplicates, skipped, landed, reopened, steps };
}

/** Fixes that landed 14 to 28 days ago, and how many reopened within 14 days of landing. */
function fixes(store: Store, now: number): { landed: number; reopened: number } {
  const checks = store
    .gapChanges()
    .filter((c) => c.change === "check")
    .map((c) => ({ gap: c.gap_id, at: c.at, result: c.detail.result }));
  let landed = 0;
  let reopened = 0;
  for (const c of checks) {
    if (c.result !== "fix-landed") continue;
    const age = now - c.at;
    if (age < FIX_MIN_DAYS * DAY_MS || age > FIX_MAX_DAYS * DAY_MS) continue;
    landed++;
    const next = checks.find((x) => x.gap === c.gap && x.at > c.at && x.result === "fix-landed");
    const again = checks.find(
      (x) =>
        x.gap === c.gap &&
        x.at > c.at &&
        x.result === "reopened" &&
        (next === undefined || x.at < next.at),
    );
    if (again !== undefined && again.at - c.at <= REOPEN_DAYS * DAY_MS) reopened++;
  }
  return { landed, reopened };
}

/** The three lines of `devd gap measures`. */
export function measureLines(m: GapMeasures): string[] {
  const skipped = m.skipped === 0 ? "" : `; ${m.skipped} skipped for incomplete events`;
  return [
    `requests raised to the owner in ${m.days} days: ${m.requests}`,
    `requests whose cause already blocked another open card with no report: ${m.duplicates} of ${m.requests}${skipped}`,
    `fixes landed 14 to 28 days ago that reopened within 14 days: ${m.reopened} of ${m.landed} (reported ${m.steps.reported}, answered ${m.steps.answered} (yes ${m.steps.yes}), fix cards ${m.steps.fixCards}, landed ${m.steps.landed})`,
  ];
}
