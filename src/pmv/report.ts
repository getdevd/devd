import { z } from "zod";
import { type CriterionRecord, storedRecords } from "../core/card-criteria.ts";
import { GAP_KINDS } from "../core/gap.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";

/** What a verifier reports: one entry for each criterion that is its own. */
const Report = z.strictObject({
  criteria: z.array(
    z.strictObject({
      n: z.number().int().positive(),
      verdict: z.enum(["PASS", "FAIL", "CANNOT_JUDGE"]),
      evidence: z.string().trim().min(1),
      /** The command that was run and its output as printed; a PASS needs both. */
      command: z.string().optional(),
      output: z.string().optional(),
      /** What blocks the check: a kind and a listed resource name. Required for CANNOT_JUDGE. */
      cause: z.strictObject({ kind: z.string().min(1), resource: z.string().min(1) }).optional(),
    }),
  ),
});

type ReportedCriterion = z.infer<typeof Report>["criteria"][number];

/** A verifier's checked report: the overall verdict and the entries in criterion order. */
export type VerifierReport = {
  readonly verdict: "PASS" | "FAIL" | "CANNOT_JUDGE";
  readonly criteria: readonly ReportedCriterion[];
  /** The numbers of entries that were not the verifier's own and were dropped, in report order. */
  readonly ignored: readonly number[];
};

/** The phases whose criteria a verifier checks; the Engineer proves the others before the merge. */
const VERIFIED: ReadonlySet<string> = new Set(["post-merge", "post-deploy", "e2e"]);

/** The numbers of the criteria a verifier checks: those of kind post-merge, post-deploy or e2e. */
export function verifierCriteria(records: readonly CriterionRecord[]): number[] {
  return records.filter((c) => VERIFIED.has(c.kind)).map((c) => c.n);
}

const PROOF_FIELDS: readonly ("command" | "output")[] = ["command", "output"];

/** Why a PASS entry lacks its command or its output, or null when every PASS holds both. */
function passWithoutProof(criteria: readonly ReportedCriterion[]): string | null {
  for (const c of criteria) {
    if (c.verdict !== "PASS") continue;
    const empty = PROOF_FIELDS.find((f) => (c[f] ?? "").trim() === "");
    if (empty !== undefined)
      return `criterion ${c.n} is PASS and needs a non-empty "${empty}": ${empty === "command" ? "the command you ran" : "the output it printed"}`;
  }
  return null;
}

/**
 * Accepts a report with exactly one well-formed entry for each wanted number.
 * Entries of other numbers are dropped and listed in `ignored`.
 * A report that misses a number is refused: the check is not done, and no verdict is stored.
 */
export function checkReport(
  raw: unknown,
  wanted: readonly number[],
): Result<VerifierReport, string> {
  const parsed = Report.safeParse(raw);
  if (!parsed.success) return err(z.prettifyError(parsed.error));
  const own = parsed.data.criteria.filter((c) => wanted.includes(c.n));
  const ignored = [
    ...new Set(parsed.data.criteria.filter((c) => !wanted.includes(c.n)).map((c) => c.n)),
  ];
  const seen = new Set<number>();
  for (const { n } of own) {
    if (seen.has(n)) return err(`criterion ${n} is reported twice`);
    seen.add(n);
  }
  const unproven = passWithoutProof(own);
  if (unproven !== null) return err(unproven);
  const uncaused = own.find((c) => c.verdict === "CANNOT_JUDGE" && c.cause === undefined);
  if (uncaused !== undefined)
    return err(
      `criterion ${uncaused.n} is CANNOT_JUDGE and needs "cause": {"kind", "resource"}; kinds: ${GAP_KINDS.join(", ")}`,
    );
  const missing = wanted.filter((n) => !seen.has(n));
  if (missing.length > 0) return err(`no entry for criterion ${missing.join(", ")}`);
  const criteria = [...own].sort((a, b) => a.n - b.n);
  // A FAIL outranks CANNOT_JUDGE: a failed check is a failed round whatever else was undecided.
  const verdict = criteria.some((c) => c.verdict === "FAIL")
    ? "FAIL"
    : criteria.some((c) => c.verdict === "CANNOT_JUDGE")
      ? "CANNOT_JUDGE"
      : "PASS";
  return ok({ verdict, criteria, ignored });
}

/** The numbers of the criteria of `card` that a verifier checks, or why its criteria cannot be read. */
export function storedVerifierCriteria(
  store: Pick<Store, "criteriaOf">,
  card: string,
): Result<number[], string> {
  const records = storedRecords(store.criteriaOf(card));
  return records.ok ? ok(verifierCriteria(records.value)) : err(records.error);
}

/** True when a criterion of the card is of kind post-deploy. */
export function hasPostDeploy(records: readonly CriterionRecord[]): boolean {
  return records.some((c) => c.kind === "post-deploy");
}

/** The numbers of the criteria of kind post-deploy, in card order. */
export function postDeployCriteria(records: readonly CriterionRecord[]): number[] {
  return records.filter((c) => c.kind === "post-deploy").map((c) => c.n);
}

/**
 * True when the card has post-deploy criteria and every criterion that a verifier checks
 * is a post-deploy criterion with actor verifier: nothing is left for the Engineer to prove.
 */
export function onlyVerifierPostDeploy(records: readonly CriterionRecord[]): boolean {
  const verified = records.filter((c) => VERIFIED.has(c.kind));
  return (
    verified.length > 0 && verified.every((c) => c.kind === "post-deploy" && c.actor === "verifier")
  );
}
