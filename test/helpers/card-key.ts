import { createHash } from "node:crypto";
import type { Store } from "../../src/core/store.ts";

/** One repo of a card in a test: its key, its worktree and the ids of its change. */
export type TestPart = {
  readonly key: string;
  readonly dir: string;
  readonly base: string;
  readonly tree: string;
};

/** The documented key digest: the sha1 hex of the lines `<repo_key> <id>\n`, in position order. */
function digest(lines: readonly (readonly [string, string])[]): string {
  return createHash("sha1")
    .update(lines.map(([key, id]) => `${key} ${id}\n`).join(""))
    .digest("hex");
}

/** The key of the one review of a card of several repos, as the design documents it. */
export function unionKey(parts: readonly TestPart[]): { base: string; tree: string } {
  return {
    base: digest(parts.map((p) => [p.key, p.base])),
    tree: digest(parts.map((p) => [p.key, p.tree])),
  };
}

/** Makes `card` a card of the repos of `parts`, each with its worktree recorded on HQ. */
export function joinRepos(store: Store, card: string, parts: readonly TestPart[]): void {
  const set = store.setCardRepos(
    card,
    parts.map((p) => ({ repo_key: p.key, clone_root: p.dir })),
  );
  if (!set.ok) throw new Error(set.error.kind);
  for (const p of parts)
    store.recordWorktree({
      card_id: card,
      machine: "hq",
      path: p.dir,
      branch: "work",
      created_at: 1,
      repo_key: p.key,
    });
}
