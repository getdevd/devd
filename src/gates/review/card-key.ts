import { HQ_MACHINE } from "../../core/config.ts";
import { err, ok, type Result } from "../../core/result.ts";
import type { RunDeps } from "../../core/run.ts";
import type { Store } from "../../core/store.ts";
import { type ChangePart, describeChangeError, type ReviewKey, reviewKeyOf } from "./change.ts";

/**
 * The worktrees of a card of several repositories, in position order, on the machine of its
 * Engineer; null for a card of one repo. A repo with no worktree there is an error: a review
 * of a part of the card would pass work it never read.
 */
export function cardParts(store: Store, card: string): Result<ChangePart[] | null, string> {
  const members = store.cardRepos(card);
  if (members.length < 2) return ok(null);
  const machine = store.newestEngineerSession(card)?.machine ?? HQ_MACHINE;
  const rows = store.worktreesOf(card, machine);
  const parts: ChangePart[] = [];
  for (const key of members) {
    const row = rows.find((r) => r.repo_key === key);
    if (row === undefined)
      return err(`${card} has no worktree for repo ${key} on ${machine}; resume its Engineer`);
    parts.push({ key, repo: row.path });
  }
  return ok(parts);
}

/**
 * The review key of a card of several repositories, read now from every worktree; null for
 * a card of one repo, whose key is its own base and tree. Review, full verify, ship and the
 * resume brief read it here, so all of them ask for the same key.
 */
export async function cardKeyOf(
  store: Store,
  card: string,
  deps: RunDeps,
): Promise<Result<ReviewKey | null, string>> {
  const parts = cardParts(store, card);
  if (!parts.ok) return parts;
  if (parts.value === null) return ok(null);
  const landed = store.repoLandings(card).filter((l) => l.merged_at !== null);
  const key = await reviewKeyOf(parts.value, landed, deps);
  return key.ok ? key : err(describeChangeError(key.error));
}
