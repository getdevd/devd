import { z } from "zod";

const Severity = z.enum(["blocker", "major", "minor"]);

export const Finding = z.strictObject({
  severity: Severity,
  /** Path from the repo root. */
  file: z.string().min(1),
  line: z.number().int().positive(),
  /** What is wrong, in one or two sentences. */
  problem: z.string().min(1),
  fix: z.string().min(1),
  /** `C<n>`: the acceptance criterion this finding says is broken. */
  criterion_ref: z
    .string()
    .regex(/^C[1-9]\d*$/)
    .nullable(),
  /** `D<n>`: the Decided entry this finding touches. */
  decided_ref: z
    .string()
    .regex(/^D[1-9]\d*$/)
    .nullable(),
  /** The id of the earlier finding this one is the same as. */
  prior_ref: z
    .string()
    .regex(/^(F[1-9]\d*|FL[1-9]\d*x[1-9]\d*)$/)
    .nullable(),
  caused_by_fix: z.boolean(),
  /** The finding says an edit serves no criterion of the card. */
  unrequested_edit: z.boolean(),
  /** A concrete failing case, when there is one. */
  evidence: z.string().min(1).nullable(),
  /** The other places the finding cites. */
  also: z.array(z.strictObject({ file: z.string().min(1), line: z.number().int().positive() })),
});
export type Finding = z.infer<typeof Finding>;

/**
 * The reviewer's answer. The `verdict` is optional and is not used: code computes the
 * verdict from the settled findings.
 */
export const Verdict = z.strictObject({
  verdict: z.enum(["PASS", "FAIL"]).optional(),
  findings: z.array(Finding),
});
export type Verdict = z.infer<typeof Verdict>;

/**
 * Reads a verdict from the reviewer's final message: the message is the JSON object,
 * optionally inside one ```json fence. Returns a reason when it is not a valid verdict.
 */
export function parseVerdict(message: string): { verdict: Verdict } | { invalid: string } {
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(message.trim());
  const text = fenced?.[1] ?? message.trim();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { invalid: "the final message is not JSON" };
  }
  const parsed = Verdict.safeParse(json);
  return parsed.success ? { verdict: parsed.data } : { invalid: z.prettifyError(parsed.error) };
}

const nullable = (type: string, extra: object = {}) => ({ type: [type, "null"], ...extra });
const lineRef = {
  type: "object",
  properties: { file: { type: "string", minLength: 1 }, line: { type: "integer", minimum: 1 } },
  required: ["file", "line"],
  additionalProperties: false,
};

/** The JSON schema sent to the provider. A hand-written twin of `Verdict`; zod still checks the reply. */
export const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["PASS", "FAIL"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: ["blocker", "major", "minor"] },
          file: { type: "string", minLength: 1 },
          line: { type: "integer", minimum: 1 },
          problem: { type: "string", minLength: 1 },
          fix: { type: "string", minLength: 1 },
          criterion_ref: nullable("string", { pattern: "^C[1-9]\\d*$" }),
          decided_ref: nullable("string", { pattern: "^D[1-9]\\d*$" }),
          prior_ref: nullable("string", { pattern: "^(F[1-9]\\d*|FL[1-9]\\d*x[1-9]\\d*)$" }),
          caused_by_fix: { type: "boolean" },
          unrequested_edit: { type: "boolean" },
          evidence: nullable("string", { minLength: 1 }),
          also: { type: "array", items: lineRef },
        },
        required: [
          "severity",
          "file",
          "line",
          "problem",
          "fix",
          "criterion_ref",
          "decided_ref",
          "prior_ref",
          "caused_by_fix",
          "unrequested_edit",
          "evidence",
          "also",
        ],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "findings"],
  additionalProperties: false,
};

/**
 * Names the invalid fields of a failed parse. A key the schema does not know is counted, not
 * named, because the reply is untrusted and the name could hold credential text.
 */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((i) =>
      i.code === "unrecognized_keys"
        ? `${i.path.join(".") || "reply"}: ${i.keys.length} unrecognized field(s)`
        : `${i.path.join(".") || "reply"}: ${i.message}`,
    )
    .join("; ");
}

/** Reads a verdict from the structured part of a reply only. Returns a reason when it is not valid. */
export function verdictOfStructured(
  structured: unknown,
): { verdict: Verdict } | { invalid: string } {
  if (structured === undefined) return { invalid: "the reply has no structured part" };
  const parsed = Verdict.safeParse(structured);
  return parsed.success ? { verdict: parsed.data } : { invalid: describeIssues(parsed.error) };
}
