import { z } from "zod";
import type { Store } from "../core/store.ts";

/** How long after the push or the pull request a check may still register. */
export const CHECK_WINDOW_MS = 3 * 60 * 1000;

const text = z.string().min(1);

export const ChecksWindowInput = z.strictObject({
  card: text,
  head: text,
  created_at: z.number().int().nonnegative(),
});
/** The window and the store's time now: HQ judges the expiry, not a worker with a skewed clock. */
export const ChecksWindow = z.strictObject({
  since: z.number(),
  until: z.number(),
  now: z.number(),
});
export type ChecksWindow = z.infer<typeof ChecksWindow>;

export const ChecksReadInput = z.strictObject({
  card: text,
  head: text,
  rule: z.enum(["named", "all-runs", "none"]),
  outcome: z.enum(["refused", "merge"]),
  results: z.array(
    z.strictObject({
      name: z.string(),
      source: z.enum(["check-run", "status"]),
      id: z.number().int(),
      state: z.enum(["pending", "success", "failure"]),
    }),
  ),
});
export type ChecksReadInput = z.infer<typeof ChecksReadInput>;

export const MergedInput = z.strictObject({
  card: text,
  head: text,
  merge_commit: text,
  /** The number of the merged pull request; none for a direct landing. */
  pr: z.number().int().positive().optional(),
  no_environment: z.boolean(),
});
export type MergedInput = z.infer<typeof MergedInput>;

/**
 * The late-check window of a card and head: written once, with the later of the newest push
 * of the head and the creation of the pull request as its start. Later calls read it back.
 */
export function recordChecksWindow(
  store: Store,
  input: z.infer<typeof ChecksWindowInput>,
): ChecksWindow {
  const i = ChecksWindowInput.parse(input);
  const match = { card: i.card, head: i.head };
  const kept = store.eventWhere("ship.checks-window", match, "oldest");
  if (kept !== null) {
    return ChecksWindow.parse({ since: kept.data.since, until: kept.data.until, now: store.now() });
  }
  const pushed = store.eventWhere("ship.pushed", { card: i.card, commit: i.head }, "newest");
  const since = Math.max(pushed === null ? 0 : pushed.at, i.created_at);
  const window = { since, until: since + CHECK_WINDOW_MS };
  store.appendEvent("ship.checks-window", { ...match, ...window });
  return { ...window, now: store.now() };
}

/** What `devd ship` read of a commit's checks when it refused on them or merged. */
export function recordChecksRead(store: Store, input: ChecksReadInput): null {
  store.appendEvent("ship.checks-read", ChecksReadInput.parse(input));
  return null;
}

/** The merged head, its merge commit and pull request number; a repeat of the same merge appends nothing. */
export function recordMerged(store: Store, input: MergedInput): null {
  const i = MergedInput.parse(input);
  const same = { card: i.card, head: i.head, merge_commit: i.merge_commit };
  const { pr, ...rest } = i;
  if (!store.eventExists("ship.merged", same))
    store.appendEvent("ship.merged", pr === undefined ? rest : { ...rest, pr });
  return null;
}
