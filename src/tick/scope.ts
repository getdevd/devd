import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseDecided, scopeParts } from "../core/card-sections.ts";
import type { Clock } from "../core/clock.ts";
import { HQ_MACHINE } from "../core/config.ts";
import { reasonedPaths } from "../core/extra-files.ts";
import { isUnresolvedKey } from "../core/ids.ts";
import type { EventRow, Store, WorktreeRow } from "../core/store.ts";
import {
  type ChangePart,
  type PartLanding,
  readChange,
  readChanges,
  reviewKeyOf,
} from "../gates/review/change.ts";
import { changedPaths } from "../gates/review/gate.ts";
import { scopeMatches } from "../gates/review/lineage.ts";
import { builtWorktreePath, worktreeBranch } from "../sessions/worktree.ts";

const isPathScope = (scope: string): boolean => scope !== "" && !/^any$/i.test(scope);

/**
 * The changed paths of the card branch in the reviews of the card (their union): the review reads the change
 * (`readChange`) and logs `changedPaths` of its diff in `review.call` (gate.ts). Null when
 * no review of the card logged paths. The HQ ledger holds the event for any machine.
 */
export function reviewedPaths(store: Store, card: string): string[] | null {
  const logged = store
    .cardEvents(card)
    .filter((x) => x.kind === "review.call" && Array.isArray(x.data.paths));
  if (logged.length === 0) return null;
  return [
    ...new Set(
      logged.flatMap((x) => (Array.isArray(x.data.paths) ? x.data.paths.map(String) : [])),
    ),
  ];
}

/**
 * The extra files a review stored with a reason (`extra_files` of its `review.call` events),
 * except the protected ones: the review code checks each of these, so no hold names them.
 */
function reasonedExtras(store: Store, card: string): Set<string> {
  const keys = store.cardRepos(card);
  return new Set(
    store
      .cardEvents(card)
      .filter((x) => x.kind === "review.call")
      .flatMap((x) => reasonedPaths(x.data.extra_files, keys)),
  );
}

/**
 * True when `path` is a git worktree whose HEAD is the card's branch. A bare or stale
 * directory would show another branch, or the parent repo's, so it does not count.
 */
function onCardBranch(path: string, branch: string): boolean {
  try {
    const link = readFileSync(join(path, ".git"), "utf8").match(/^gitdir: (.+)$/m)?.[1];
    if (link === undefined) return false;
    const head = readFileSync(join(resolve(path, link.trim()), "HEAD"), "utf8").trim();
    return head === `ref: refs/heads/${branch}`;
  } catch {
    return false;
  }
}

/** The result of the scope lookup: the paths, or the reason it refused (null paths). */
export type BranchPaths =
  | { readonly paths: string[]; readonly refused?: undefined; readonly final?: undefined }
  | { readonly paths: null; readonly refused: string; readonly final?: true };

const refusal = (refused: string): BranchPaths => ({ paths: null, refused });
/** A refusal that no other machine can answer: the rows of the card itself conflict. */
const finalRefusal = (refused: string): BranchPaths => ({ paths: null, refused, final: true });

/**
 * The paths the card branch changes now, against the default branch, read from the card's
 * worktree: the stored row's path and branch first; a card with no row builds
 * `<repo>/.devd/worktrees/<key>` in the first of `repos` that has one. The paths are an empty
 * list when the branch has no change, and null with a `refused` reason when no worktree is
 * here, two rows hold one key and machine, or its diff cannot be read: the caller then
 * refuses, and does not use the review history.
 */
export async function branchPathsOf(
  repos: readonly string[],
  card: string,
  clock: Clock,
  read: typeof readChange = readChange,
  direct: readonly string[] = [],
  recorded: readonly WorktreeRow[] = [],
  /** The repo keys of a card of several repos (`store.cardRepos`); empty for a one-repo card. */
  members: readonly string[] = [],
): Promise<BranchPaths> {
  // An `unresolved` key is history only: no worktree is looked up for it (key card D8).
  if (isUnresolvedKey(card))
    return finalRefusal(`${card} is an unresolved key: no worktree is looked up`);
  // D2: the card's own rows come first, retained or not, with their stored path and branch.
  const own = recorded.filter((row) => row.card_id === card && row.machine === HQ_MACHINE);
  // A one-repo card has one row; two rows are ambiguous, so the lookup refuses and names both.
  if (own.length > 1 && members.length === 0)
    return finalRefusal(
      `${card} has ${own.length} worktree rows on ${HQ_MACHINE}: ${own.map((row) => `${row.path} (${row.branch})`).join(" and ")}`,
    );
  const branchAt = (path: string): string =>
    own.find((row) => row.path === path)?.branch ?? worktreeBranch(card);
  // The stored row is the worktree of the card. `direct` (such as the cwd of the card's
  // session) is read only for a card with no row; then an unreadable session branch is not
  // replaced by a clone.
  const built = repos
    .map((repo) => builtWorktreePath(repo, card))
    // A built path that a row of another card holds is that card's worktree: refused.
    .filter(
      (path) =>
        !recorded.some(
          (row) => row.machine === HQ_MACHINE && row.path === path && row.card_id !== card,
        ),
    );
  const candidates =
    own.length > 0 ? own.map((row) => row.path) : direct.length > 0 ? direct : built;
  const worktree = candidates.find((path) => onCardBranch(path, branchAt(path)));
  if (worktree === undefined) return refusal(`no worktree of ${card} is on its branch here`);
  const change = await read(worktree, undefined, { clock, logger: { log: () => {} } });
  if (change.ok) return { paths: [...new Set(changedPaths(change.value.diff))] };
  return change.error.kind === "empty"
    ? { paths: [] }
    : refusal(`the diff of ${worktree} cannot be read`);
}

/** `branchPathsOf` without the reason: the paths, or null when it refused. */
export async function currentBranchPaths(
  ...args: Parameters<typeof branchPathsOf>
): Promise<string[] | null> {
  return (await branchPathsOf(...args)).paths;
}

/**
 * The paths a card of several repos changes now, each with its `<key>/` prefix, as review
 * names them. Null when the worktree of any part is not on the card branch or cannot be
 * read: no part is skipped, so the caller refuses. A repo that landed and still holds its
 * landed tree adds no path, as in the review.
 */
export async function currentPartsPaths(
  parts: readonly ChangePart[],
  landings: readonly PartLanding[],
  card: string,
  clock: Clock,
  read: typeof readChanges = readChanges,
): Promise<string[] | null> {
  if (parts.some((part) => !onCardBranch(part.repo, worktreeBranch(card)))) return null;
  const deps = { clock, logger: { log: () => {} } };
  const key = await reviewKeyOf(parts, landings, deps);
  if (!key.ok) return null;
  const change = await read(key.value, deps);
  if (change.ok) return [...new Set(changedPaths(change.value.diff))];
  return change.error.kind === "empty" ? [] : null;
}

/** The paths no scope names, left out those of an extra file that a review stored with a reason. */
function unnamed(
  paths: readonly string[],
  scopes: readonly string[],
  unreviewed: boolean,
  reasoned: ReadonlySet<string>,
): string[] {
  return paths.filter(
    (p) =>
      !reasoned.has(p) &&
      (unreviewed ||
        !(
          scopes.some((sc) => scopeMatches(sc, p)) ||
          // A card's own tests and test registry rows belong to its outcome.
          (scopes.length > 0 && p.startsWith("test/"))
        )),
  );
}

/**
 * The changed paths that match no `scope:` path of the card text. A scope that is not a
 * path, such as `any`, matches none. An active hold (a `scope-hold` deferral not followed by
 * a `scope-clear`) stays after a card edit, and when the paths are unknown, until the latest
 * spec review passed for the current card text.
 */
export function scopeOf(
  store: Store,
  card: string,
  paths: readonly string[] | null,
  text: string,
  live = false,
  approval?: boolean,
): string[] {
  // Compare with the latest card text that passed spec review, so an unreviewed edit clears nothing.
  const rows = store.specReviewsForCard(card);
  // The stored state decides, when the text read now is the stored text: a tracker edit that the
  // store has not seen yet is no passed text.
  const passedNow =
    approval ?? (store.specPassed(card) && store.latestCardText(card)?.description === text);
  const stored = rows.findLast((r) => r.verdict === "PASS" && r.draft !== null)?.draft ?? null;
  // No passed text to compare with: the current text counts as unreviewed and names nothing.
  const unreviewed = !passedNow && stored === null;
  const decided = parseDecided(passedNow ? text : (stored ?? text));
  const scopes = decided.ok
    ? decided.value.flatMap((d) => scopeParts(d.scope)).filter((x) => isPathScope(x))
    : [];
  // Zero declared scope entries: nothing to compare, the legacy behaviour.
  const current = parseDecided(text);
  const none =
    (!current.ok || current.value.length === 0) && (!decided.ok || decided.value.length === 0);
  const open = none ? [] : unnamed(paths ?? [], scopes, unreviewed, reasonedExtras(store, card));
  // Paths read from the branch now are the whole truth: an old hold does not outlive a revert.
  return open.length > 0 || live || passedNow ? open : (heldScope(store, card) ?? []);
}

const SCOPE_STAGES = ["scope-hold", "scope-told", "scope-tl-told", "scope-clear"];
const TOLD_STAGES = ["scope-told", "scope-tl-told"];

/** The scope events of the card, oldest first. */
const scopeEvents = (store: Store, card: string): EventRow[] =>
  store
    .cardEvents(card)
    .filter((x) => x.kind === "tick.deferral" && SCOPE_STAGES.includes(String(x.data.stage)));

const pathsOf = (e: EventRow | undefined): string[] =>
  Array.isArray(e?.data.paths) ? e.data.paths.map(String) : [];

/** The paths of the card's active scope hold; null when none. */
export function heldScope(store: Store, card: string): string[] | null {
  const e = scopeEvents(store, card).findLast((x) => !TOLD_STAGES.includes(String(x.data.stage)));
  return e === undefined || e.data.stage === "scope-clear" ? null : pathsOf(e);
}

/**
 * True when the `stage` marker (`scope-told` for the card comment, `scope-tl-told` for the
 * parent tell) was written for exactly these paths since the active hold began.
 */
export function toldScope(
  store: Store,
  card: string,
  paths: readonly string[],
  stage: "scope-told" | "scope-tl-told" = "scope-told",
): boolean {
  const events = scopeEvents(store, card);
  const start = events.findLastIndex((x) => !TOLD_STAGES.includes(String(x.data.stage)));
  return events
    .slice(start + 1)
    .some((e) => e.data.stage === stage && pathsOf(e).join("\0") === paths.join("\0"));
}

/** The refusal text for a mismatch: the paths and what to do. */
export const scopeMismatchLine = (card: string, paths: readonly string[]): string =>
  `${card}: the branch changes ${paths.join(", ")}, which no Decided scope names; edit the card text and pass the spec review. The review cap stays until then.`;

/** The tell to the parent for a hold: the card, the paths and the next step. */
export const scopeHoldTell = (card: string, paths: readonly string[]): string =>
  `${card} is held: the branch changes ${paths.join(", ")}, which no Decided scope names. Next step: edit the card text, pass the spec review, then raise the cap.`;

/** Records that a spec PASS released the card's active hold; nothing when none is active. */
export function clearScopeHold(store: Store, card: string): void {
  if (heldScope(store, card) === null) return;
  store.appendEvent("tick.deferral", {
    card,
    stage: "scope-clear",
    error: "scope-clear",
    paths: [],
  });
}
