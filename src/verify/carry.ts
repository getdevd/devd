import { z } from "zod";
import type { AfterCleanRebase } from "../core/config.ts";
import { err, ok, type Result } from "../core/result.ts";

/** The file in the worktree's `.devd` directory that lists every step a verify skipped. */
export const VERIFY_RESULT_FILE = ".devd/.verify-result";

type SkippedStep = "review" | "tests" | "full" | "static";

/** One skipped step: what, why, and the verified head whose PASS stands in for it. */
export type SkipLine = {
  readonly step: SkippedStep;
  readonly reason: string;
  readonly carriedFrom: string;
};

/** What a verify after a clean rebase knows about the earlier PASS result. */
export type CarryFacts = {
  /** The head of the earlier PASS result (`CARRIED_FROM`); null when there is none. */
  readonly carriedFrom: string | null;
  /** The branch's own diff has the same patch id as at that head. */
  readonly samePatch: boolean;
  /** The base delta touches a file the branch changed. */
  readonly overlap: boolean;
  readonly testsPassedAtSource: boolean;
  readonly reviewPassedAtSource: boolean;
  /** The full stage passed at the earlier head's key. */
  readonly fullPassedAtSource: boolean;
  /** A: the files the branch changed, from the earlier base to the earlier head. */
  readonly branchFiles: readonly string[];
  /** B: the files master changed, from the earlier base to the new one. A rename counts both paths. */
  readonly baseFiles: readonly string[];
  /** The test files of the earlier result's fix check; they count as the card's own files. */
  readonly fixCheckFiles?: readonly string[];
};

export type CarryPlan = {
  readonly review: "run" | "skip";
  readonly tests: "run" | "skip";
  /** Lint and the fix check never skip. */
  readonly lint: "run";
  readonly fix_check: "run";
  readonly skips: readonly SkipLine[];
};

/** The record a skipping verify stores with its result. The merge guard reads it. */
export const CarryRecord = z.strictObject({
  carried_from: z.string().min(1),
  /** The head the record was made for. */
  head: z.string().min(1),
  patch_id: z.string().min(1),
  skipped: z.array(z.enum(["review", "tests", "full", "static"])),
  /** Null: no result was recorded. Only true lets the merge guard accept the head. */
  lint_passed: z.boolean().nullable(),
  fix_check_passed: z.boolean().nullable(),
});
export type CarryRecord = z.infer<typeof CarryRecord>;

const RUN_ALL: CarryPlan = {
  review: "run",
  tests: "run",
  lint: "run",
  fix_check: "run",
  skips: [],
};

/**
 * Decides which steps a clean rebase skips. A step skips only when the repo's setting
 * allows it and a recorded PASS for that step exists at `carriedFrom`. A changed patch
 * id, or no earlier result, runs everything.
 */
export function planAfterCleanRebase(cfg: AfterCleanRebase, facts: CarryFacts): CarryPlan {
  const from = facts.carriedFrom;
  if (from === null || !facts.samePatch) return RUN_ALL;
  const skips: SkipLine[] = [];
  const reviewSkips =
    cfg.review === "skip-if-same-patch" && !facts.overlap && facts.reviewPassedAtSource;
  if (reviewSkips) {
    skips.push({
      step: "review",
      reason: "same patch id, and the base delta touches no file of the branch",
      carriedFrom: from,
    });
  }
  const testsSkip = cfg.tests === "skip" && facts.testsPassedAtSource;
  if (testsSkip) {
    skips.push({
      step: "tests",
      reason: "clean rebase with the same patch id; the repo config skips the full test run",
      carriedFrom: from,
    });
  }
  return {
    ...RUN_ALL,
    review: reviewSkips ? "skip" : "run",
    tests: testsSkip ? "skip" : "run",
    skips,
  };
}

/**
 * The line that lets the full stage carry its earlier PASS over a clean rebase, or null. It
 * needs the clean-rebase record (`carriedFrom`), the same patch, an earlier full PASS, and
 * file sets A and B that share no path. Anything else can change the result.
 */
export function planFullCarry(facts: CarryFacts): SkipLine | null {
  const from = facts.carriedFrom;
  if (from === null || !facts.samePatch || !facts.fullPassedAtSource) return null;
  const { branchFiles: a, baseFiles: b } = facts;
  // A failed git read never reaches here (`readCarryFacts` returns its error), so an empty
  // set is a real answer: master may have added only an empty commit.
  const branch = new Set(a);
  if (b.some((f) => branch.has(f))) return null;
  return {
    step: "full",
    reason: `clean rebase with the same patch id; branch and master share no changed file; A (branch): ${a.join(", ")}; B (master): ${b.join(", ")}`,
    carriedFrom: from,
  };
}

/**
 * The line that lets a full run take the stage 1 PASS of the tree before a clean rebase, or
 * null. It needs the clean-rebase record (`carriedFrom`), the same patch, an earlier stage 1
 * PASS, and no path in both A (the branch's files and the fix check's test files) and B
 * (the files the default branch changed). A build-only repo has stage 1 as its only build.
 */
export function planStaticCarry(facts: CarryFacts, buildOnly = false): SkipLine | null {
  const from = facts.carriedFrom;
  if (buildOnly || from === null || !facts.samePatch || !facts.testsPassedAtSource) return null;
  const a = [...new Set([...facts.branchFiles, ...(facts.fixCheckFiles ?? [])])];
  const own = new Set(a);
  if (facts.baseFiles.some((f) => own.has(f))) return null;
  return {
    step: "static",
    reason: `clean rebase with the same patch id; branch and master share no changed file; A (branch): ${a.join(", ")}; B (master): ${facts.baseFiles.join(", ")}`,
    carriedFrom: from,
  };
}

/** The `.verify-result` text: one line per skip, `skipped <step>: <reason> CARRIED_FROM=<head>`. */
export function skipLines(skips: readonly SkipLine[]): string {
  return skips
    .map((s) => `skipped ${s.step}: ${s.reason} CARRIED_FROM=${s.carriedFrom}\n`)
    .join("");
}

export type GuardInput = {
  /** The earlier verified head. */
  readonly verifiedHead: string;
  /** The head the PR has now. */
  readonly prHead: string;
  /** The patch id of the branch's diff now. */
  readonly patchId: string | null;
  readonly carry: CarryRecord | null;
};

/**
 * A head that differs from the verified head is accepted only with a carry record that
 * names that exact head, has the same patch id, and shows lint and the fix check passed.
 * A later head change needs a new record, even when the patch id still matches.
 */
export function mergeGuard(input: GuardInput): Result<null, string> {
  const { carry } = input;
  if (carry === null) {
    return input.prHead === input.verifiedHead
      ? ok(null)
      : err("the head changed since the verified head and has no carry record");
  }
  if (carry.head !== input.prHead) {
    return err(`the carry record names head ${carry.head}, not the PR head ${input.prHead}`);
  }
  if (input.patchId === null || carry.patch_id !== input.patchId) {
    return err("the patch id differs from the carry record");
  }
  if (carry.lint_passed !== true || carry.fix_check_passed !== true) {
    return err("the carry record shows lint or the fix check did not pass");
  }
  return ok(null);
}

/** The file `devd ship` writes in the worktree after a rebase without conflict. */
export const CLEAN_REBASE_FILE = ".devd/clean-rebase.json";

/**
 * A clean rebase: the tree before it and the head after it. The tree, not the head, links
 * to the verified result: a squash before the rebase changes the head and keeps the tree.
 */
export const CleanRebase = z.strictObject({
  from_tree: z.string().min(1),
  to_head: z.string().min(1),
});
export type CleanRebase = z.infer<typeof CleanRebase>;

/** Runs a git command in the worktree; stdin is optional. */
export type GitText = (args: readonly string[], stdin?: string) => Promise<Result<string, string>>;

export type EarlierResult = {
  readonly base: string;
  readonly head: string;
  readonly tree: string;
  /** The head of the first PASS this result carried from; unset when it ran every step. */
  readonly origin?: string | undefined;
  readonly passed: boolean;
  readonly reviewPassed: boolean;
  /** The full stage passed at this result's key; unset counts as no. */
  readonly fullPassed?: boolean | undefined;
  /** The test files of this result's fix check. */
  readonly fixCheckFiles?: readonly string[] | undefined;
};

async function patchIdOf(
  git: GitText,
  base: string,
  head: string,
): Promise<Result<string | null, string>> {
  const diff = await git(["diff", "-U0", base, head]);
  if (!diff.ok) return diff;
  if (diff.value === "") return ok(null);
  const id = await git(["patch-id", "--verbatim"], `${diff.value}\n`);
  if (!id.ok) return id;
  const first = id.value.split(/\s+/)[0] ?? "";
  return ok(first === "" ? null : first);
}

/** The branch's patch id at `base..head`; null for an empty diff. */
export const branchPatchId = patchIdOf;

/**
 * Reads the facts for `planAfterCleanRebase`: the earlier PASS result against the current
 * base and head. A git failure returns the error; the caller then runs everything.
 */
export async function readCarryFacts(
  git: GitText,
  earlier: EarlierResult | null,
  now: { readonly base: string; readonly head: string },
  rebase: CleanRebase | null,
): Promise<Result<CarryFacts, string>> {
  const none: CarryFacts = {
    carriedFrom: null,
    samePatch: false,
    overlap: false,
    testsPassedAtSource: false,
    reviewPassedAtSource: false,
    fullPassedAtSource: false,
    branchFiles: [],
    baseFiles: [],
  };
  // The same base is no rebase: a new commit on it is a change to verify in full.
  if (earlier === null || earlier.base === now.base) return ok(none);
  // Only a rebase that `devd ship` made without conflict, from the earlier verified tree to this head.
  if (rebase?.from_tree !== earlier.tree || rebase.to_head !== now.head) return ok(none);
  const from = earlier.origin ?? earlier.head;
  const before = await patchIdOf(git, earlier.base, earlier.head);
  if (!before.ok) return before;
  const after = await patchIdOf(git, now.base, now.head);
  if (!after.ok) return after;
  const same = before.value !== null && before.value === after.value;
  if (!same) return ok({ ...none, carriedFrom: from });
  const mine = await git(["diff", "--name-only", "-z", now.base, now.head]);
  if (!mine.ok) return mine;
  const delta = await git(["diff", "--name-only", "-z", "--no-renames", earlier.base, now.base]);
  if (!delta.ok) return delta;
  const branch = await git([
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    earlier.base,
    earlier.head,
  ]);
  if (!branch.ok) return branch;
  const changed = new Set(mine.value.split("\0").filter((p) => p !== ""));
  const baseFiles = delta.value.split("\0").filter((p) => p !== "");
  const overlap = baseFiles.some((p) => changed.has(p));
  return ok({
    carriedFrom: from,
    samePatch: true,
    overlap,
    testsPassedAtSource: earlier.passed,
    reviewPassedAtSource: earlier.reviewPassed,
    fullPassedAtSource: earlier.fullPassed === true,
    branchFiles: branch.value.split("\0").filter((p) => p !== ""),
    baseFiles,
    fixCheckFiles: earlier.fixCheckFiles ?? [],
  });
}
