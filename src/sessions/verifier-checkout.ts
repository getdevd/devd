import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { err, ok, type Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";
import { prepareWorktree } from "./setup.ts";
import { git, type WorktreeDeps } from "./worktree.ts";

/**
 * What a verifier checks out: the landed commit of each repo, and the suffix that names the
 * checkouts (`<card>-<suffix>`): the landing `seq`, or the first 12 characters of the commit
 * when the card has no landing row. `repo_key` is null for a card of one repo.
 */
export const VerifierCheckout = z.strictObject({
  suffix: z.string().min(1),
  landed: z
    .array(z.strictObject({ repo_key: z.string().min(1).nullable(), commit: z.string().min(1) }))
    .min(1),
  /** True for a rehearsal: the commits are the card branch's, not a landing's. */
  rehearsal: z.literal(true).optional(),
  /** The ref on origin that holds the commits, fetched before the checkout. */
  ref: z.string().min(1).optional(),
});
export type VerifierCheckout = z.infer<typeof VerifierCheckout>;

/** The folder of the verifier checkouts in a clone. */
export function verifierCheckoutPath(clone: string, card: string, suffix: string): string {
  return join(clone, ".devd", "verifier", `${card}-${suffix}`);
}

/** The checkout `makeVerifierCheckouts` made for one repo, with the clone it belongs to. */
export type MadeCheckout = {
  readonly clone: string;
  readonly path: string;
  readonly commit: string;
};

/**
 * Makes one detached checkout of a landed commit in each clone, in order. A checkout that
 * exists at its commit is kept; one at another commit is made again. Each checkout then gets
 * the repo's setup command, once (a marker keeps a repeat call from running it again), so a
 * criterion that runs the gate finds its packages. When one repo fails, setup included, the
 * checkouts this call made are removed.
 */
export async function makeVerifierCheckouts(
  card: string,
  suffix: string,
  repos: readonly { readonly clone: string; readonly commit: string }[],
  deps: WorktreeDeps,
  ref?: string,
): Promise<Result<MadeCheckout[], string>> {
  const made: MadeCheckout[] = [];
  const undo = async () => {
    for (const m of made.toReversed()) await removeCheckout(m.clone, m.path, deps);
  };
  for (const { clone, commit } of repos) {
    const one = await makeOne(card, suffix, clone, commit, deps, ref);
    if (!one.ok) {
      await undo();
      return one;
    }
    made.push(one.value);
  }
  return ok(made);
}

/** One repo's checkout: made or kept at the commit, then set up. A failure leaves it removed. */
async function makeOne(
  card: string,
  suffix: string,
  clone: string,
  commit: string,
  deps: WorktreeDeps,
  ref?: string,
): Promise<Result<MadeCheckout, string>> {
  const path = verifierCheckoutPath(clone, card, suffix);
  // A repo with no origin has nothing to fetch; the commit must then be there already.
  await git(clone, ["fetch", "origin"], deps);
  // A rehearsal commit is on a ref that the default fetch does not take.
  if (ref !== undefined) await git(clone, ["fetch", "origin", ref], deps);
  const has = await git(clone, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], deps);
  if (!has.ok) return err(`${clone} has no commit ${commit}`);
  const head = existsSync(path) ? await git(path, ["rev-parse", "HEAD"], deps) : null;
  if (head !== null && !(head.ok && head.value === has.value))
    await removeCheckout(clone, path, deps);
  if (head === null || !head.ok || head.value !== has.value) {
    const added = await git(clone, ["worktree", "add", "--detach", path, commit], deps);
    if (!added.ok) return added;
  }
  const ready = await setUp(clone, path, deps);
  if (!ready.ok) {
    await removeCheckout(clone, path, deps);
    return ready;
  }
  return ok({ clone, path, commit });
}

/** Runs the repo's setup command in a checkout, once: the setup marker stops a repeat. */
async function setUp(
  clone: string,
  path: string,
  deps: WorktreeDeps,
): Promise<Result<void, string>> {
  const done = await prepareWorktree(path, deps, clone);
  return done.ok ? done : err(`setup of ${path} failed: ${done.error}`);
}

/** Removes one checkout and forgets it in git's list; a directory already gone is pruned. */
async function removeCheckout(
  clone: string,
  path: string,
  deps: WorktreeDeps,
): Promise<Result<string, string>> {
  if (!existsSync(path)) return git(clone, ["worktree", "prune"], deps);
  return git(clone, ["worktree", "remove", "--force", path], deps);
}

/** Records a checkout on `machine`, so the tick can remove it when its landing is settled. */
export function recordCheckout(
  store: Store,
  card: string,
  machine: string,
  checkout: VerifierCheckout,
  made: MadeCheckout,
): void {
  store.appendEvent("verifier.checkout", {
    card,
    machine,
    suffix: checkout.suffix,
    clone: made.clone,
    path: made.path,
    commit: made.commit,
  });
}
