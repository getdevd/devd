import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { err, ok, type Result } from "../core/result.ts";
import { ReviewHistory } from "../core/store.ts";

const ObjectId = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "must be a git object id");

/** The ways `devd eval review-plant` breaks a line the change added. */
const PlantOperator = z.enum(["flip", "drop-check", "drop-assert"]);

/** One defect planted in a clean case: line `line` of `file` was `before` and is now `after`. */
export const Defect = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  operator: PlantOperator,
  before: z.string(),
  /** The new text of the line; null deletes it. */
  after: z.string().nullable(),
  /** The clean case the defect was planted in. */
  twin: z.string().min(1),
});
export type Defect = z.infer<typeof Defect>;

/**
 * One review case: a historical review round, the store rows it saw and the card text. A
 * `planted` case is a `clean` case with one defect. Operator sets live outside the repository.
 */
export const ReviewCase = z
  .strictObject({
    name: z.string().regex(/^[A-Za-z0-9._-]+$/, "must be a plain directory name"),
    kind: z.enum(["clean", "planted", "fix-round"]),
    /** A local clone that holds the objects of the round. */
    repo: z.string().refine(isAbsolute, "must be an absolute path"),
    base_commit: ObjectId,
    head_tree: ObjectId,
    /** When the round ran: a budget `rebased_at` later than this is cleared on restore. */
    round_at: z.number().int().nonnegative(),
    card: z.strictObject({
      id: z.string().min(1),
      title: z.string(),
      description: z.string(),
    }),
    restore: ReviewHistory,
    defect: Defect.optional(),
  })
  .refine((c) => (c.kind === "planted") === (c.defect !== undefined), {
    message: "a planted case has a defect and no other case has one",
  });
export type ReviewCase = z.infer<typeof ReviewCase>;

/** The cases of a set, in name order, and `set`: the SHA-256 of its sorted case files. */
type ReviewSet = { readonly cases: ReviewCase[]; readonly set: string };

/** Reads every `<dir>/<name>/case.json`; the name must equal the case's `name`. */
export function loadReviewCases(dir: string): Result<ReviewSet, string> {
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return err(`cases directory ${dir} is missing or unreadable`);
  }
  if (names.length === 0) return err(`cases directory ${dir} has no cases`);
  const hash = createHash("sha256");
  const cases: ReviewCase[] = [];
  for (const name of names) {
    let text: string;
    try {
      text = readFileSync(join(dir, name, "case.json"), "utf8");
    } catch {
      return err(`case ${name}: case.json is missing or unreadable`);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return err(`case ${name}: case.json is not JSON`);
    }
    const parsed = ReviewCase.safeParse(json);
    if (!parsed.success) return err(`case ${name}: case.json ${z.prettifyError(parsed.error)}`);
    if (parsed.data.name !== name) return err(`case ${name}: its name is ${parsed.data.name}`);
    hash.update(`${name}/case.json\0${text}\0`);
    cases.push(parsed.data);
  }
  return ok({ cases, set: hash.digest("hex") });
}

/** The JSON text a case is written as; the same case always gives the same bytes. */
export const caseText = (c: ReviewCase): string => `${JSON.stringify(c, null, 2)}\n`;

const Place = z.strictObject({ file: z.string(), line: z.number().int() });

/** A settled finding as a trial record keeps it. */
export const RecordFinding = z.strictObject({
  id: z.string(),
  severity: z.enum(["blocker", "major", "minor"]),
  file: z.string(),
  line: z.number().int(),
  also: z.array(Place),
  disposition: z.string(),
  prior_ref: z.string().nullable(),
  problem: z.string(),
  /** The arbiter's answer when it judged the finding's id, else null. */
  arbiter: z.strictObject({ holds: z.boolean(), reason: z.string() }).nullable(),
});
export type RecordFinding = z.infer<typeof RecordFinding>;

const tokens = z.number().int().nonnegative().nullable();

/** One trial of one case in one arm. `error` is set only when `outcome` is `error`. */
export const ReviewRecord = z.strictObject({
  set: z.string(),
  case: z.string(),
  kind: z.enum(["clean", "planted", "fix-round"]),
  trial: z.number().int().positive(),
  arm: z.enum(["old", "new"]),
  model: z.string(),
  tool: z.string(),
  devd_version: z.string(),
  outcome: z.enum(["PASS", "FAIL", "no-verdict", "error"]),
  error: z.string().optional(),
  findings: z.array(RecordFinding),
  duration_ms: z.number().int().nonnegative().nullable(),
  input_tokens: tokens,
  cache_read_tokens: tokens,
  cache_creation_tokens: tokens,
  output_tokens: tokens,
  prompt_chars: z.number().int().nonnegative().nullable(),
  /** The tool uses of the review call; absent in a record of a build before it was kept. */
  tool_calls: z.number().int().nonnegative().nullable().optional(),
  /** The ledger charge of the trial's claude calls; absent in a record of an older build. */
  cost_usd: z.number().nonnegative().optional(),
  /** The arguments of each claude call of the trial; absent in a record of an older build. */
  claude_args: z.array(z.array(z.string())).optional(),
});
export type ReviewRecord = z.infer<typeof ReviewRecord>;

/** The records of an arm's JSON lines file. */
export function reviewRecords(text: string): Result<ReviewRecord[], string> {
  const records: ReviewRecord[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return err(`line ${i + 1} is not JSON`);
    }
    const parsed = ReviewRecord.safeParse(json);
    if (!parsed.success) return err(`line ${i + 1}: ${z.prettifyError(parsed.error)}`);
    records.push(parsed.data);
  }
  return ok(records);
}
