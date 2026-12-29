import { z } from "zod";
import { EngineerUsage } from "./engineer-case.ts";
import { StopRecord } from "./guard.ts";
import { CaseMajority } from "./majority.ts";
import { TlTrial } from "./tl-case.ts";

export const SuiteTrial = z.strictObject({
  variant: z.enum(["baseline", "candidate"]),
  attempt: z.number().int().positive(),
  result: TlTrial,
});
export type SuiteTrial = z.infer<typeof SuiteTrial>;

const Variant = z.enum(["baseline", "candidate"]);
const GradeCounts = z.strictObject({
  correctness: z.number(),
  autonomy: z.number(),
  scope: z.number(),
  bounded: z.number(),
});
const TokenCount = z.strictObject({
  known: z.number(),
  missing_attempts: z.number(),
  total: z.number().nullable(),
  per_pass: z.number().nullable(),
});
const TokenKey = EngineerUsage.keyof();
const Summary = z.strictObject({
  variant: Variant,
  attempts: z.number(),
  passed: z.number(),
  failed: z.number(),
  errors: z.number(),
  first_attempt_passes: z.number(),
  all_recorded_attempts_pass_cases: z.number(),
  grade_passes: GradeCounts,
  duration_ms: z.number(),
  ms_per_pass: z.number().nullable(),
  tokens: z.record(TokenKey, TokenCount),
});
export const TlSuiteReport = z.strictObject({
  version: z.literal(1),
  harness_version: z.string(),
  role: z.enum(["tl", "em"]).default("tl"),
  complete: z.boolean(),
  mode: z.enum(["screen", "repeated"]),
  model: z.string(),
  corpus_hash: z.string(),
  plan: z.array(
    z.strictObject({ case: z.string(), attempt: z.number().int().positive(), variant: Variant }),
  ),
  trials: z.array(SuiteTrial),
  summaries: z.array(Summary),
  /** The majority result of each role for each case; a case is changed when they differ. */
  cases: z.array(CaseMajority).default([]),
  delta: z
    .strictObject({
      /** Cases passed by majority: candidate minus baseline. */
      passed: z.number(),
      /** Trials passed, as a total: candidate minus baseline. */
      trials_passed: z.number(),
      duration_ms: z.number(),
      grade_passes: GradeCounts,
      tokens: z.record(TokenKey, z.number().nullable()),
    })
    .nullable() /** Set when the run stopped before every planned trial ran. */,
  stopped: StopRecord.optional(),
});

/** Alternating order avoids always giving one role the earlier run. */
export function tlPlan(names: readonly string[], repeats: number, paired: boolean) {
  return Array.from({ length: repeats }, (_, round) =>
    names.flatMap((name, index) => {
      const variants: SuiteTrial["variant"][] = paired
        ? (round + index) % 2 === 0
          ? ["baseline", "candidate"]
          : ["candidate", "baseline"]
        : ["candidate"];
      return variants.map((variant) => ({ case: name, attempt: round + 1, variant }));
    }),
  ).flat();
}

const TOKEN_KEYS: (keyof z.infer<typeof EngineerUsage>)[] = [
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
];

/** Include failed attempts and unknown usage; never select the best run. */
export function summarizeTls(trials: readonly SuiteTrial[]) {
  return (["baseline", "candidate"] satisfies SuiteTrial["variant"][]).flatMap((variant) => {
    const rows = trials.filter((t) => t.variant === variant);
    if (rows.length === 0) return [];
    const results = rows.map((r) => r.result);
    const names = [...new Set(results.map((r) => r.case))];
    const passed = results.filter((r) => r.outcome === "passed").length;
    return [
      {
        variant,
        attempts: rows.length,
        passed,
        failed: results.filter((r) => r.outcome === "failed").length,
        errors: results.filter((r) => r.outcome === "error").length,
        first_attempt_passes: rows.filter((r) => r.attempt === 1 && r.result.outcome === "passed")
          .length,
        all_recorded_attempts_pass_cases: names.filter((name) =>
          results.filter((r) => r.case === name).every((r) => r.outcome === "passed"),
        ).length,
        grade_passes: Object.fromEntries(
          (
            ["correctness", "autonomy", "scope", "bounded"] satisfies (keyof NonNullable<
              z.infer<typeof TlTrial>["grade"]
            >)[]
          ).map((key) => [key, results.filter((r) => r.grade?.[key] === true).length]),
        ),
        duration_ms: results.reduce((n, r) => n + r.duration_ms, 0),
        ms_per_pass: passed === 0 ? null : results.reduce((n, r) => n + r.duration_ms, 0) / passed,
        tokens: Object.fromEntries(
          TOKEN_KEYS.map((key) => {
            const missing = results.filter((r) => r.usage?.[key] == null).length;
            const known = results.reduce((n, r) => n + (r.usage?.[key] ?? 0), 0);
            return [
              key,
              {
                known,
                missing_attempts: missing,
                total: missing === 0 ? known : null,
                per_pass: passed === 0 || missing > 0 ? null : known / passed,
              },
            ];
          }),
        ),
      },
    ];
  });
}
