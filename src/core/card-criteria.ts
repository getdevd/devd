import { z } from "zod";
import { isCapabilityName } from "./capability-names.ts";
import { type Row, rows } from "./markdown-rows.ts";
import { err, ok, type Result } from "./result.ts";

const KindName = z.enum(["unit", "pre-merge", "post-merge", "post-deploy", "e2e"]);
const NeedName = z.enum([
  "person",
  "staging-write",
  "live-post",
  "browser",
  "computer-use",
  "network",
  "secrets",
  "installed-release",
  "full-suite",
  "long-run",
]);
const FieldName = z.enum(["kind", "actor", "host", "repo", "tools", "run", "output", "assert"]);

/** The kinds of a criterion: the phases of the phase table. */
export const CRITERION_KINDS = KindName.options;
export type CriterionKind = z.infer<typeof KindName>;

/** The names beyond the machine capabilities that a `tools` list may hold. */
export const NEED_NAMES = NeedName.options;

/** Who runs a post-deploy or e2e criterion. */
export const ACTORS: readonly string[] = ["verifier", "tick", "person"];

/** One acceptance criterion of a card, as written in its `C<n> | ...` record line. */
export type CriterionRecord = {
  readonly n: number;
  readonly kind: CriterionKind;
  readonly actor: string | null;
  readonly host: string | null;
  readonly repo: string | null;
  readonly tools: readonly string[];
  readonly run: readonly string[];
  readonly output: string | null;
  readonly assert: string;
};

/** The first fault of a criteria section. `field` is null for a line or heading with no field. */
export type CriteriaError = {
  /** 1-based line in the description. */
  readonly line: number;
  readonly field: string | null;
  readonly text: string;
  readonly problem: string;
};

/** The fields of a record, in the order they must appear. */
export const FIELDS: readonly string[] = FieldName.options;
/** The fields that every record needs, and the extra ones that a post-deploy or e2e record needs. */
export const REQUIRED_FIELDS: readonly string[] = ["kind", "assert"];
export const LATE_FIELDS: readonly string[] = ["actor", "host", "output"];
type Field = z.infer<typeof FieldName>;

const CRITERIA_FORM =
  "C<n> | kind: <kind> | actor: <actor> | host: <host> | repo: <repo> | tools: <names> | run: <commands> | output: <path> | assert: <text>";

const RECORD_START = /^(?:- )?C(\d+) \| /;
const OPENING = /^## acceptance criteria\s*$/i;
const HEADING = /^#{1,6}\s/;
const PROCESS_FREE_WORD = /^[A-Za-z0-9._-]+$/;

type Piece = { readonly name: string; readonly value: string };
type Split =
  | { readonly pieces: Piece[] }
  | { readonly field: string | null; readonly problem: string };

/** The end of the value that starts at `from`: the next `|` outside backtick spans, or the end. */
function valueEnd(rest: string, from: number): { end: number; open: boolean } {
  let open = false;
  let end = from;
  while (end < rest.length && (open || rest[end] !== "|")) {
    if (rest[end] === "`") open = !open;
    end += 1;
  }
  return { end, open };
}

/**
 * Splits the rest of a record line into `name: value` pieces. The separator `|` counts outside
 * backtick spans only, and `assert` takes the rest of the line.
 */
function split(rest: string): Split {
  const pieces: Piece[] = [];
  let i = 0;
  while (i <= rest.length) {
    const head = /^([A-Za-z]+):[ \t]*/.exec(rest.slice(i));
    if (head === null) {
      const word = /^[^|]*/.exec(rest.slice(i))?.[0].trim() ?? "";
      return { field: null, problem: `"${word}" is not a "<field>: <value>" part` };
    }
    const name = head[1] ?? "";
    i += head[0].length;
    if (name === "assert") return { pieces: [...pieces, { name, value: rest.slice(i).trim() }] };
    const { end, open } = valueEnd(rest, i);
    if (open) return { field: name, problem: "a backtick span is not closed" };
    pieces.push({ name, value: rest.slice(i, end).trim() });
    if (end >= rest.length) return { pieces };
    i = end + 1;
    while (rest[i] === " ") i += 1;
  }
  return { pieces };
}

const outputProblem = (value: string): string | null => {
  if (/\s/.test(value)) return "an output is one path with no whitespace";
  const path = normalizedOutput(value);
  return path.startsWith("/") || path.startsWith("~/")
    ? null
    : "an output is an absolute path or starts with ~/";
};

const toolsProblem = (value: string): string | null => {
  const unknown = toolNames(value).find((t) => !validTool(t));
  return unknown === undefined ? null : `"${unknown}" is not a capability`;
};

const VALUE_CHECKS: Readonly<Record<Field, (value: string) => string | null>> = {
  kind: (v) =>
    KindName.safeParse(v).success
      ? null
      : `unknown kind "${v}"; the kinds are ${CRITERION_KINDS.join(", ")}`,
  actor: (v) =>
    ACTORS.includes(v) ? null : `unknown actor "${v}"; the actors are ${ACTORS.join(", ")}`,
  host: (v) => (PROCESS_FREE_WORD.test(v) ? null : "a host is one word"),
  repo: (v) => (/^\S+$/.test(v) ? null : "a repo is one word"),
  tools: toolsProblem,
  run: (v) =>
    /^`[^`]*[^`\s][^`]*`(?: +`[^`]*[^`\s][^`]*`)*$/.test(v)
      ? null
      : "run is one or more backticked commands separated by spaces",
  output: outputProblem,
  assert: () => null,
};

/** What is wrong with the value of a field, or null. */
function valueProblem(name: Field, value: string): string | null {
  return value === "" ? "the value is empty" : VALUE_CHECKS[name](value);
}

const toolNames = (value: string): string[] =>
  value
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "");

const validTool = (name: string): boolean =>
  NeedName.safeParse(name.toLowerCase()).success || isCapabilityName(name);

const normalizedOutput = (value: string): string => value.replace(/^\\(?=~)/, "");

const commandsOf = (value: string): string[] =>
  [...value.matchAll(/`([^`]*)`/g)].map((m) => (m[1] ?? "").trim()).filter((c) => c !== "");

type Draft = { fields: Map<Field, string>; assert: string; line: number };

const opensSection = (row: Row): boolean => !row.fenced && OPENING.test(row.text);
const endsSection = (row: Row): boolean => !row.fenced && HEADING.test(row.text);

/** A description that has the section: its rows with line numbers, or the second heading's line. */
function sectionOf(
  all: readonly Row[],
): { readonly body: { line: number; row: Row }[] } | CriteriaError {
  const first = all.findIndex(opensSection);
  if (first < 0) return { body: [] };
  const after = all.slice(first + 1);
  const length = after.findIndex(endsSection);
  const inside = length < 0 ? after : after.slice(0, length);
  const second = all.findIndex((row, i) => i > first && opensSection(row));
  if (second >= 0)
    return {
      line: second + 1,
      field: null,
      text: all[second]?.text ?? "",
      problem: "a second Acceptance criteria section",
    };
  return { body: inside.map((row, i) => ({ line: first + 2 + i, row })) };
}

const fail = (line: number, field: string | null, text: string, problem: string) =>
  err<CriteriaError>({ line, field, text, problem });

/** The fields of one record line, in order, or the first fault. */
function readFields(
  line: number,
  text: string,
  pieces: readonly Piece[],
): Result<Map<Field, string>, CriteriaError> {
  const fields = new Map<Field, string>();
  let last = -1;
  for (const { name, value } of pieces) {
    const parsed = FieldName.safeParse(name);
    if (!parsed.success) return fail(line, name, text, `unknown field "${name}"`);
    const field = parsed.data;
    if (fields.has(field)) return fail(line, name, text, `the field "${name}" comes twice`);
    const at = FIELDS.indexOf(field);
    if (at < last) return fail(line, name, text, `the field "${name}" is out of order`);
    last = at;
    const bad = valueProblem(field, value);
    if (bad !== null) return fail(line, name, text, bad);
    fields.set(field, value);
  }
  return ok(fields);
}

/** The first field that a record of this kind must have and lacks. */
function missingField(fields: ReadonlyMap<Field, string>): { field: Field; kind: string } | null {
  const kind = fields.get("kind") ?? "";
  const late = kind === "post-deploy" || kind === "e2e";
  const need: readonly Field[] = late
    ? ["kind", "actor", "host", "output", "assert"]
    : ["kind", "assert"];
  const field = need.find((f) => !fields.has(f));
  return field === undefined ? null : { field, kind };
}

/** One record line (already known to start with `C<n> | `) as its fields, or the first fault. */
function readRecord(
  line: number,
  text: string,
  rest: string,
): Result<{ fields: Map<Field, string> }, CriteriaError> {
  const parts = split(rest);
  if ("problem" in parts) return fail(line, parts.field, text, parts.problem);
  const fields = readFields(line, text, parts.pieces);
  if (!fields.ok) return fields;
  const lacks = missingField(fields.value);
  if (lacks === null) return ok({ fields: fields.value });
  const why =
    lacks.field === "kind" || lacks.field === "assert"
      ? `the field "${lacks.field}" is missing`
      : `a ${lacks.kind} criterion needs the field "${lacks.field}"`;
  return fail(line, lacks.field, text, why);
}

/** A non-record line of the section: a continuation of the last record, or a fault. */
function continuation(line: number, text: string, last: Draft | undefined): CriteriaError | null {
  if (!/^(?: {2}|\t)/.test(text))
    return {
      line,
      field: null,
      text,
      problem: `not a criterion record, write one as: ${CRITERIA_FORM}`,
    };
  if (last === undefined)
    return {
      line,
      field: null,
      text,
      problem: "a continuation line comes before the first record",
    };
  last.assert = `${last.assert}\n${text.trim()}`;
  return null;
}

function toRecord(d: Draft, i: number): CriterionRecord {
  const get = (f: Field): string | null => d.fields.get(f) ?? null;
  const output = get("output");
  return {
    n: i + 1,
    kind: KindName.parse(get("kind")),
    actor: get("actor"),
    host: get("host"),
    repo: get("repo"),
    tools: toolNames(get("tools") ?? ""),
    run: commandsOf(get("run") ?? ""),
    output: output === null ? null : normalizedOutput(output),
    assert: d.assert,
  };
}

/** Reads one non-blank, unfenced line of the section into `drafts`; the fault, if any. */
function readLine(line: number, text: string, drafts: Draft[]): CriteriaError | null {
  const start = RECORD_START.exec(text);
  if (start === null) return continuation(line, text, drafts.at(-1));
  const n = Number(start[1]);
  if (String(n) !== start[1] || n !== drafts.length + 1)
    return {
      line,
      field: null,
      text,
      problem: `expected C${drafts.length + 1}, found C${start[1]}`,
    };
  const draft = readRecord(line, text, text.slice(start[0].length));
  if (!draft.ok) return draft.error;
  drafts.push({ fields: draft.value.fields, assert: draft.value.fields.get("assert") ?? "", line });
  return null;
}

/**
 * The criterion records of the card's `## Acceptance criteria` section, or the first fault. No
 * partial list is returned. A description with no such section, or an empty one, gives no records.
 */
export function readCriteria(
  description: string,
): Result<readonly CriterionRecord[], CriteriaError> {
  const section = sectionOf(rows(description));
  if ("problem" in section) return err(section);
  const drafts: Draft[] = [];
  // A blank line and a fenced line are never read: neither is a record, a continuation or a fault.
  for (const { line, row } of section.body) {
    if (row.text.trim() === "" || row.fenced) continue;
    const bad = readLine(line, row.text, drafts);
    if (bad !== null) return err(bad);
  }
  return ok(drafts.map(toRecord));
}

/** One line for the author: where the first fault is and what it is. */
export function describeCriteriaError(e: CriteriaError): string {
  const where = e.field === null ? "" : `, field ${e.field}`;
  return `malformed criterion record, line ${e.line}${where}: ${e.problem}: "${e.text}"`;
}

/** What the store holds for the criteria of one card. */
export type StoredCriteria =
  | { readonly status: "records"; readonly records: readonly CriterionRecord[] }
  | { readonly status: "error"; readonly reason: string }
  | { readonly status: "no-text" };

/** The stored records, or the reason a reader must refuse: never an empty list for a missing text. */
export function storedRecords(stored: StoredCriteria): Result<readonly CriterionRecord[], string> {
  if (stored.status === "records") return ok(stored.records);
  return err(stored.status === "error" ? stored.reason : "no saved text for the card");
}

/** The record as the fields it was written with, without its `C<n>` label. */
export function renderRecord(c: CriterionRecord): string {
  const parts = [`kind: ${c.kind}`];
  if (c.actor !== null) parts.push(`actor: ${c.actor}`);
  if (c.host !== null) parts.push(`host: ${c.host}`);
  if (c.repo !== null) parts.push(`repo: ${c.repo}`);
  if (c.tools.length > 0) parts.push(`tools: ${c.tools.join(", ")}`);
  if (c.run.length > 0) parts.push(`run: ${c.run.map((r) => `\`${r}\``).join(" ")}`);
  if (c.output !== null) parts.push(`output: ${c.output}`);
  parts.push(`assert: ${c.assert}`);
  return parts.join(" | ");
}

/**
 * The records of a draft text that is not saved, none when it does not validate. A caller that
 * must refuse an invalid card calls `readCriteria` itself.
 */
export function draftRecords(description: string): readonly CriterionRecord[] {
  const read = readCriteria(description);
  return read.ok ? read.value : [];
}

/** One bad line of a criteria section, with every fault of it. */
export type BadLine = { readonly line: number; readonly text: string; readonly problems: string[] };

/** Every fault of one record line: each wrong field name or value, then each missing field. */
function recordProblems(rest: string): string[] {
  const parts = split(rest);
  if ("problem" in parts) return [parts.problem];
  const problems: string[] = [];
  const fields = new Map<Field, string>();
  const seen = new Set<Field>();
  let last = -1;
  for (const { name, value } of parts.pieces) {
    const parsed = FieldName.safeParse(name);
    if (!parsed.success) {
      problems.push(`unknown field "${name}"; the fields are ${FIELDS.join(", ")}`);
      continue;
    }
    const at = FIELDS.indexOf(parsed.data);
    if (seen.has(parsed.data)) problems.push(`the field "${name}" comes twice`);
    else if (at < last) problems.push(`the field "${name}" is out of order`);
    seen.add(parsed.data);
    last = Math.max(last, at);
    const bad = valueProblem(parsed.data, value);
    if (bad === null) fields.set(parsed.data, value);
    else problems.push(`field ${name}: ${bad}`);
  }
  const lacks = missingField(fields);
  if (lacks !== null && !problems.some((p) => p.startsWith(`field ${lacks.field}:`)))
    problems.push(
      `the field "${lacks.field}" is missing for a ${lacks.kind || "record"} criterion`,
    );
  return problems;
}

/**
 * Every bad line of the criteria section, each with all its faults, not only the first. A
 * description that `readCriteria` accepts has none.
 */
export function badCriteriaLines(description: string): readonly BadLine[] {
  const section = sectionOf(rows(description));
  if ("problem" in section)
    return [{ line: section.line, text: section.text, problems: [section.problem] }];
  const bad: BadLine[] = [];
  let records = 0;
  for (const { line, row } of section.body) {
    if (row.text.trim() === "" || row.fenced) continue;
    const start = RECORD_START.exec(row.text);
    if (start !== null) records += 1;
    const found = badLineOf(line, row.text, start, records);
    if (found !== null) bad.push(found);
  }
  return bad;
}

/** The faults of one non-blank line of the section, or null. `records` counts this line's record. */
function badLineOf(
  line: number,
  text: string,
  start: RegExpExecArray | null,
  records: number,
): BadLine | null {
  if (start === null) {
    if (/^(?: {2}|\t)/.test(text) && records > 0) return null;
    return {
      line,
      text,
      problems: [`not a criterion record, write one as: ${CRITERIA_FORM}`],
    };
  }
  const problems = recordProblems(text.slice(start[0].length));
  if (String(Number(start[1])) !== start[1] || Number(start[1]) !== records)
    problems.unshift(`expected C${records}, found C${start[1]}`);
  return problems.length > 0 ? { line, text, problems } : null;
}

/** The refusal text for the writer: each bad line with each of its faults. */
export function describeBadLines(bad: readonly BadLine[]): string {
  return bad
    .map((b) => `malformed criterion record, line ${b.line}: ${b.problems.join("; ")}: "${b.text}"`)
    .join("\n");
}
