import { z } from "zod";
import { draftRecords } from "../core/card-criteria.ts";
import { classOf, criteriaOf, criterionBlock, criterionNumbers, type Records } from "../pmv/pmv.ts";

/** The field of the spec-review reply that lists slow criteria with no `[pre-merge]` tag. */
export const SLOW_FIELD = "untagged_slow_criteria";

/** The field of the spec-review reply that lists the criteria that run the changed code for real. */
export const REAL_RUN_FIELD = "real_run_criteria";

/** The field of the spec-review reply that lists the criteria whose proof waits more than 2 hours. */
export const LONG_WAIT_FIELD = "long_wait_criteria";

/** The field of the spec-review reply that lists the criteria that prove more than the card title asks. */
export const BEYOND_TITLE_FIELD = "beyond_title_criteria";

/** The shape of the machine-read part of the spec-review reply. */
export const SPEC_REPLY_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["PASS", "FAIL"] },
    review_text: { type: "string" },
    untagged_slow_criteria: { type: "array", items: { type: "integer" } },
    real_run_criteria: { type: "array", items: { type: "integer" } },
    long_wait_criteria: { type: "array", items: { type: "integer" } },
    beyond_title_criteria: { type: "array", items: { type: "integer" } },
  },
  required: [
    "verdict",
    "review_text",
    "untagged_slow_criteria",
    "real_run_criteria",
    "long_wait_criteria",
    "beyond_title_criteria",
  ],
  additionalProperties: false,
};

/** The element check of a list field, built from the schema so that the schema decides what is read. */
function elementOf(field: { items: { type: string } }) {
  return field.items.type === "integer" ? z.number().int() : z.never();
}

const SlowNumbers = z.array(elementOf(SPEC_REPLY_SCHEMA.properties.untagged_slow_criteria));
const RealRunNumbers = z.array(elementOf(SPEC_REPLY_SCHEMA.properties.real_run_criteria));
const LongWaitNumbers = z.array(elementOf(SPEC_REPLY_SCHEMA.properties.long_wait_criteria));
const BeyondTitleNumbers = z.array(elementOf(SPEC_REPLY_SCHEMA.properties.beyond_title_criteria));
const SpecReply = z.strictObject({
  verdict: z.enum(["PASS", "FAIL"]),
  review_text: z.string(),
  [SLOW_FIELD]: SlowNumbers,
  [REAL_RUN_FIELD]: RealRunNumbers,
  [LONG_WAIT_FIELD]: LongWaitNumbers,
  [BEYOND_TITLE_FIELD]: BeyondTitleNumbers.default([]),
});

/** Explain invalid fields using the domain schema. */
export function specReviewError(structured: unknown): string {
  const parsed = SpecReply.safeParse(structured);
  if (!parsed.success) {
    const fields = [
      ...new Set(
        parsed.error.issues.flatMap((issue) =>
          issue.code === "unrecognized_keys" ? issue.keys : [issue.path[0] ?? "reply"],
        ),
      ),
    ];
    return `Invalid structured spec review: ${fields.join(", ")}`;
  }
  return "Invalid structured spec review: review_text";
}

/** The review text of a valid structured reply, kept exactly as the model wrote it. */
export function specReviewText(structured: unknown): string | null {
  const parsed = SpecReply.safeParse(structured);
  return parsed.success ? parsed.data.review_text : null;
}

/** Reject an explicit verdict in the text that contradicts the structured verdict. */
export function specReviewVerdict(structured: unknown): "PASS" | "FAIL" | null {
  const parsed = SpecReply.safeParse(structured);
  if (!parsed.success) return null;
  const said = parsed.data.review_text.matchAll(/^VERDICT: (PASS|FAIL)[ \t]*$/gm);
  return [...said].some((match) => match[1] !== parsed.data.verdict) ? null : parsed.data.verdict;
}

/** Prompt text that names the field and the three triggers. */
export const SLOW_ASK = `In the structured reply, put the complete verdict and findings in 'review_text'. Set '${SLOW_FIELD}' to a JSON array of integers ([] for none). List each criterion that has no [pre-merge] tag and needs any of: the gate time of the branch measured against main, a live call, or more than 2 min of run time. Do not list criteria already assigned to [post-merge], [post-deploy] or [e2e]; keep their declared phase and required evidence.`;

/** True when criterion `n` is of a later kind (`post-deploy` or `e2e`): its phase allows a slow run. */
function fitsByDefault(records: Records, n: number): boolean {
  const c = criterionBlock(records, n);
  return c !== null && classOf(c) !== null;
}

/**
 * The numbers of the `untagged_slow_criteria` field of the parsed structured reply, kept only
 * when the card has the criterion and has not assigned it to a pre-merge or later phase. A reply with no
 * structured part, or a field that is not an array of integers, gives none.
 */
export function slowField(structured: unknown, card: string): number[] {
  const parsed = z.object({ [SLOW_FIELD]: SlowNumbers }).safeParse(structured);
  if (!parsed.success) return [];
  const records = draftRecords(card);
  const known = new Set(criterionNumbers(records));
  const phases = criteriaOf(records);
  const tagged = new Set([...phases.preMerge, ...phases.postMerge]);
  return [...new Set(parsed.data[SLOW_FIELD])]
    .filter((n) => known.has(n) && !tagged.has(n) && !fitsByDefault(records, n))
    .sort((x, y) => x - y);
}

/** The reply with a FAIL finding for each untagged slow criterion. A PASS line becomes FAIL. */
export function withSlowFindings(message: string, structured: unknown, card: string): string {
  const numbers = slowField(structured, card);
  if (numbers.length === 0) return message;
  const lines = message.split("\n");
  const at = lines.findIndex((l) => l.trim() !== "");
  if (at >= 0 && lines[at] === "VERDICT: PASS") lines[at] = "VERDICT: FAIL";
  const found = numbers.map(
    (n) =>
      `- [high] FAIL: criterion ${n} is slow (gate time against main, a live call, or over 2 min) and has no [pre-merge] tag. Tag it [pre-merge].`,
  );
  return `${lines.join("\n")}\n${found.join("\n")}`;
}

/** Prompt text that names the long-wait field and the 2 hour limit. */
export const LONG_WAIT_ASK = `Set '${LONG_WAIT_FIELD}' to a JSON array of integers ([] for none) that lists each criterion, of any phase, whose evidence cannot be complete within 2 hours after the change is merged and installed: an observation window longer than 2 hours, a wait for a scheduled or natural event with no bound under 2 hours, or a count of future cards or days. Do not list a criterion only because its command runs long before merge.`;

/** The numbers of the `long_wait_criteria` field that the card has. None when the field is absent. */
export function longWaitField(structured: unknown, card: string): number[] {
  const parsed = z.object({ [LONG_WAIT_FIELD]: LongWaitNumbers }).safeParse(structured);
  if (!parsed.success) return [];
  const known = new Set(criterionNumbers(draftRecords(card)));
  return [...new Set(parsed.data[LONG_WAIT_FIELD])]
    .filter((n) => known.has(n))
    .sort((x, y) => x - y);
}

/** The reply with a FAIL finding for each criterion whose proof waits more than 2 hours. */
export function withLongWaitFindings(message: string, structured: unknown, card: string): string {
  const numbers = longWaitField(structured, card);
  if (numbers.length === 0) return message;
  const lines = message.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^VERDICT: PASS[ \t]*$/.test(lines[i] ?? "")) lines[i] = "VERDICT: FAIL";
  }
  const found = numbers.map((n) =>
    marked(
      `- [high] FAIL: criterion ${n} needs a wait of more than 2 hours after merge. Rewrite it so its proof completes within 2 hours: plant the case, shorten the window, or use existing records.`,
    ),
  );
  return `${lines.join("\n")}\n${found.join("\n")}`;
}

/** Prompt text that names the beyond-title field. Sent only when the prompt has a card title line. */
export const BEYOND_TITLE_ASK = `Set '${BEYOND_TITLE_FIELD}' to a JSON array of integers ([] for none) that lists each criterion that proves more than the card title asks. Judge scope against the card title and not against the Goal.`;

/**
 * The numbers of the `beyond_title_criteria` field that the card has. None when the field is
 * absent, or when the prompt had no title line: a file draft is never failed on this field.
 */
export function beyondTitleField(structured: unknown, card: string, titled: boolean): number[] {
  if (!titled) return [];
  const parsed = z.object({ [BEYOND_TITLE_FIELD]: BeyondTitleNumbers }).safeParse(structured);
  if (!parsed.success) return [];
  const known = new Set(criterionNumbers(draftRecords(card)));
  return [...new Set(parsed.data[BEYOND_TITLE_FIELD])]
    .filter((n) => known.has(n))
    .sort((x, y) => x - y);
}

/** The reply with a FAIL finding for each criterion that proves more than the card title asks. */
export function withBeyondTitleFindings(
  message: string,
  structured: unknown,
  card: string,
  titled: boolean,
): string {
  const numbers = beyondTitleField(structured, card, titled);
  if (numbers.length === 0) return message;
  const lines = message.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^VERDICT: PASS[ \t]*$/.test(lines[i] ?? "")) lines[i] = "VERDICT: FAIL";
  }
  const found = numbers.map((n) =>
    marked(
      `- [high] FAIL: criterion ${n} proves more than the card title asks; drop it or split the card.`,
    ),
  );
  return `${lines.join("\n")}\n${found.join("\n")}`;
}

/** Prompt text that names the real-run field and says what a real run is. */
export const REAL_RUN_ASK = `Set '${REAL_RUN_FIELD}' to a JSON array of integers ([] for none) that lists each criterion that executes the changed behavior through a real entry point and checks an observable result (the repo's local stack, the built CLI or binary, a real HTTP request to a running service, or a real render); a test runner may drive the real process, but a test that replaces the changed code's collaborators with mocks or fakes is not a real run, and a run that does not exercise the changed behavior (for example a version print) is not one. When the card has a '## No real run' section, give a '- [high] ' finding if the section does not name the actual constraint that blocks a run and the closest check that is feasible, or if the changed behavior can be run with the means the card already names; a short reason that does both is accepted.`;

/**
 * The numbers of the `real_run_criteria` field, kept only when the card has the criterion and
 * its declared phase is before the merge: not [post-merge], [post-deploy] or [e2e]. Null when
 * the reply has no such field or the field is not an array of integers.
 */
export function realRunField(structured: unknown, card: string): number[] | null {
  const parsed = z.object({ [REAL_RUN_FIELD]: RealRunNumbers }).safeParse(structured);
  if (!parsed.success) return null;
  const records = draftRecords(card);
  const known = new Set(criterionNumbers(records));
  const later = new Set(criteriaOf(records).postMerge);
  return [...new Set(parsed.data[REAL_RUN_FIELD])]
    .filter((n) => {
      const c = criterionBlock(records, n);
      return known.has(n) && !later.has(n) && (c === null || classOf(c) === null);
    })
    .sort((x, y) => x - y);
}

/** The heading line of the section that says why a card has no real run before merge. */
export const NO_REAL_RUN_HEADING = "## No real run";

/**
 * The reason of the card's `## No real run` section: the text after that heading line, up to
 * the next heading line or the end of the card. A heading inside a code fence is not a heading.
 * Null when the card has no such section.
 */
export function noRealRunReason(card: string): string | null {
  let fence: string | null = null;
  let reason: string[] | null = null;
  for (const line of card.split("\n")) {
    const next = fenceAfter(fence, line);
    const heading = fence === null && next === null && /^ {0,3}#{1,6}(\s|$)/.test(line);
    fence = next;
    if (!heading) reason?.push(line);
    else if (reason !== null) break;
    else if (line === NO_REAL_RUN_HEADING) reason = [];
  }
  return reason === null ? null : reason.join("\n");
}

/**
 * The open code fence after a line, or null: a fence is its run of backticks or tildes. Only a
 * line of the same character, at least as long and with nothing after it, closes the fence.
 */
function fenceAfter(fence: string | null, line: string): string | null {
  const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  const marks = run?.[1] ?? "";
  if (fence === null) return run === null ? null : marks;
  const closes = marks.startsWith(fence) && (run?.[2] ?? "").trim() === "";
  return closes ? null : fence;
}

/** True when the card has a `## No real run` section with any text. The reviewer judges the reason. */
export function hasNoRealRunSection(card: string): boolean {
  return (noRealRunReason(card) ?? "").replace(/\s/g, "").length > 0;
}

const BUN_VALUE_OPTIONS = new Set([
  "-t",
  "-r",
  "--timeout",
  "--test-name-pattern",
  "--rerun-each",
  "--preload",
  "--reporter",
  "--reporter-outfile",
  "--coverage-reporter",
  "--coverage-dir",
  "--max-concurrency",
  "--seed",
  "--cwd",
  "--config",
]);

/** True when the arguments of `bun test` hold a path or filter: a word that is no option and no option value. */
function hasPath(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (!a.startsWith("-")) return true;
    if (BUN_VALUE_OPTIONS.has(a) && !a.includes("=") && !(args[i + 1] ?? "-").startsWith("-")) i++;
  }
  return false;
}

/** The words of the first simple command of a span: quotes group words, an unquoted separator ends it. */
function shellWords(span: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote = "";
  for (const ch of span) {
    if (quote !== "") {
      if (ch === quote) quote = "";
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word += "";
    } else if (/[;&|<>]/.test(ch)) {
      break;
    } else if (/\s/.test(ch)) {
      if (word !== "") words.push(word);
      word = "";
    } else {
      word += ch;
    }
  }
  if (word !== "") words.push(word);
  return words;
}

/** True when a backticked span is a full-suite run: `scripts/test-run.sh --all`, or `bun test` with no path. */
function isFullSuiteCommand(span: string): boolean {
  const words = shellWords(span);
  if (words[0] === "bash" || words[0] === "sh") words.shift();
  const [exe, ...args] = words;
  if (exe === undefined) return false;
  if (/(^|\/)test-run\.sh$/.test(exe)) return args.includes("--all");
  if (exe === "bun" && args[0] === "test") {
    return !hasPath(args.slice(1));
  }
  return false;
}

/** The marker code puts at the end of a finding it computes. */
export const CHECK_MARK = " (code check)";

/** A finding line with the check marker at its end. */
export function marked(line: string): string {
  return `${line}${CHECK_MARK}`;
}

/** The reply with a FAIL finding for each [post-merge] criterion whose command runs the full suite. */
export function withFullSuiteFindings(message: string, card: string): string {
  const records = draftRecords(card);
  const numbers = criteriaOf(records)
    .postMerge.filter((n) => {
      const commands = criterionBlock(records, n)?.run ?? [];
      return commands.some((c) => isFullSuiteCommand(c));
    })
    .sort((x, y) => x - y);
  if (numbers.length === 0) return message;
  const lines = message.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^VERDICT: PASS[ \t]*$/.test(lines[i] ?? "")) lines[i] = "VERDICT: FAIL";
  }
  const found = numbers.map(
    (n) =>
      `- [high] FAIL: criterion ${n} is tagged [post-merge] and runs the full test suite, which cannot finish inside the pmv deadline. Tag it [pre-merge], or name a narrower command.${CHECK_MARK}`,
  );
  return `${lines.join("\n")}\n${found.join("\n")}`;
}

/** The claim of the real-run finding: code finds its own line by it. */
const NO_REAL_RUN_CLAIM = "no criterion runs the changed code for real before merge";

/** The finding of a card that no criterion runs for real before merge. */
export const NO_REAL_RUN_FINDING = marked(
  `- [high] FAIL: ${NO_REAL_RUN_CLAIM}. Add a criterion with \`kind: pre-merge\` and \`actor: verifier\` that names one command: the smallest real run that shows the change (local stack, the real CLI, a real request or render). Or add a section "${NO_REAL_RUN_HEADING}" that names the actual constraint that blocks a run and the closest check that is feasible. Keep every post-deploy criterion; add the real run as a new criterion.`,
);

/**
 * The reply with one FAIL finding when the reviewer listed no before-merge real-run criterion
 * and the card has no valid `## No real run` section. A PASS line becomes FAIL. A reply with
 * no valid field is left as it is: it has no verdict.
 */
export function withRealRunFindings(message: string, structured: unknown, card: string): string {
  const kept = realRunField(structured, card);
  if (kept === null) return message;
  // Code alone decides this finding: a copy the reviewer carried from an earlier round goes.
  const lines = message.split("\n").filter((l) => !l.includes(NO_REAL_RUN_CLAIM));
  if (kept.length > 0 || hasNoRealRunSection(card)) return lines.join("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^VERDICT: PASS[ \t]*$/.test(lines[i] ?? "")) lines[i] = "VERDICT: FAIL";
  }
  return `${lines.join("\n").trimEnd()}\n${NO_REAL_RUN_FINDING}`;
}
