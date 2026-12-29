import { storedRecords } from "../core/card-criteria.ts";
import { isInstalledEnvironment, type PmvEnvironment } from "../core/config.ts";
import { CardId } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { ProofRow, Store } from "../core/store.ts";
import type { Shown } from "../pmv/landed-env.ts";
import { postDeployCriteria } from "../pmv/report.ts";
import type { LandedLedger } from "../ship/ledger.ts";
import type { GitRunner } from "../vcs/git.ts";
import { HQ } from "./spawn.ts";
import { type TipState, tipState } from "./worktrees.ts";

/** What the already-satisfied finish reads besides the card's own store rows. */
export type SatisfiedReads = {
  readonly store: Store;
  readonly git: GitRunner;
  readonly ledger: LandedLedger;
  /** The repo's `pmv_environment` for the worktree at `cwd`, or undefined when it has none. */
  readonly environmentOf: (cwd: string) => Result<PmvEnvironment | undefined, string>;
  /** Whether the environment runs `commit` or a descendant of it, read for the worktree at `cwd`. */
  readonly shows: (env: PmvEnvironment, commit: string, cwd: string) => Promise<Shown>;
};

/** The name a proof carries for the environment a post-deploy criterion needs. */
export function environmentName(env: PmvEnvironment): "installed" | "web" {
  return isInstalledEnvironment(env) ? "installed" : "web";
}

const short = (commit: string) => commit.slice(0, 12);

/** Why one criterion's newest proof does not hold at `head`, or null. */
export function proofRefusal(
  n: number,
  proof: ProofRow | undefined,
  head: string,
  needs: string | null,
): string | null {
  if (proof === undefined) return `criterion ${n} has no proof`;
  if (proof.verdict !== "PASS") return `the proof of criterion ${n} has verdict ${proof.verdict}`;
  if ((proof.command ?? "") === "" || (proof.output ?? "") === "")
    return `the proof of criterion ${n} holds no ${proof.command === undefined ? "command" : "output"}; record it again with --command and --output`;
  if (proof.commit !== head)
    return `the proof of criterion ${n} was recorded against ${short(proof.commit)}, not the checked-out commit ${short(head)}`;
  if (needs !== null && proof.environment !== needs)
    return `the proof of criterion ${n} was not recorded in its required environment (${needs})`;
  return null;
}

/** Why the worktree is not clean and checked out at the default branch tip, or null. */
function treeRefusal(card: string, state: TipState): string | null {
  const { head, tip, changes, ahead, behind } = state;
  if (ahead > 0 || changes.length > 0)
    return `the worktree of ${card} has a commit or an uncommitted change beyond the default branch tip ${short(tip)}; ship it through devd verify, review and ship`;
  if (behind > 0)
    return `the worktree of ${card} is at ${short(head)}, behind the default branch tip ${short(tip)}; update it and prove the criteria again on the tip`;
  return null;
}

/** The environment each `[post-deploy]` criterion needs, or why the repo names none. */
function neededEnvironment(
  deployed: ReadonlySet<number>,
  reads: SatisfiedReads,
  cwd: string,
): Result<PmvEnvironment | null, string> {
  if (deployed.size === 0) return ok(null);
  const env = reads.environmentOf(cwd);
  if (!env.ok) return env;
  if (env.value === undefined)
    return err(
      `criterion ${[...deployed].join(", ")} is post-deploy but the repo has no pmv_environment`,
    );
  return ok(env.value);
}

/**
 * Whether a card whose requested behavior already exists may finish without a landing.
 * Reads only. It holds when the card has no merge time, its one worktree is clean and
 * checked out at the default branch tip, and every numbered criterion has a PASS proof
 * against that commit; a `[post-deploy]` proof must also name the repo's environment.
 * Returns the checked-out commit, or every cause of the refusal.
 */
export async function satisfiedCommit(
  card: string,
  reads: SatisfiedReads,
): Promise<Result<string, string>> {
  const { store } = reads;
  const row = await reads.ledger.getCard(CardId.parse(card));
  if (!row.ok) return row;
  if ((row.value?.merge_time ?? null) !== null)
    return err(
      `card ${card} already has a merge time; finish it with devd done, without --already-satisfied`,
    );
  const worktrees = store.worktreesOf(card, HQ);
  const [own] = worktrees;
  if (own === undefined) return err(`card ${card} has no worktree recorded; nothing to prove`);
  if (worktrees.length > 1)
    return err(
      `card ${card} has ${worktrees.length} worktrees; the already-satisfied finish covers one`,
    );
  const state = await tipState(own, reads.git);
  if (!state.ok) return state;
  const tree = treeRefusal(card, state.value);
  if (tree !== null) return err(tree);
  const stored = storedRecords(store.criteriaOf(card));
  if (!stored.ok) return err(`card ${card}: ${stored.error}`);
  const records = stored.value;
  // A criterion whose actor is the verifier is proven by the verifier, not by the Engineer.
  const numbers = records.filter((c) => c.actor !== "verifier").map((c) => c.n);
  if (records.length === 0) return err(`card ${card} has no criterion record to prove`);
  const proofs = await reads.ledger.cardProofs(card);
  if (!proofs.ok) return proofs;
  const deployed = new Set(postDeployCriteria(records));
  const needs = neededEnvironment(deployed, reads, own.path);
  if (!needs.ok) return needs;
  const { head } = state.value;
  // A proof label alone does not show where it ran: the environment must run the checked-out commit.
  if (needs.value !== null) {
    const shown = await reads.shows(needs.value, head, own.path);
    if (shown !== "yes")
      return err(
        `the ${environmentName(needs.value)} environment does not show ${short(head)} (${shown}); a post-deploy criterion needs the environment to run the checked-out commit`,
      );
  }
  const refusals = numbers
    .map((n) =>
      proofRefusal(
        n,
        proofs.value.find((p) => p.criterion === n),
        head,
        deployed.has(n) && needs.value !== null ? environmentName(needs.value) : null,
      ),
    )
    .filter((r): r is string => r !== null);
  return refusals.length === 0 ? ok(head) : err(refusals.join("; "));
}
