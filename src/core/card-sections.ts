import { z } from "zod";
import {
  describeCriteriaError,
  draftRecords,
  readCriteria,
  renderRecord,
} from "./card-criteria.ts";
import { type Row, rows } from "./markdown-rows.ts";
import { err, ok, type Result } from "./result.ts";
import type { CardClass } from "./store.ts";

export type DecidedEntry = {
  readonly id: string;
  readonly scope: string;
  readonly topic: string;
  readonly reason: string;
};

export type DecidedError = {
  /** 1-based line in the description. */
  readonly line: number;
  readonly text: string;
  readonly message: string;
};

export type Criterion = { readonly id: string; readonly text: string };

const FORM = "D<n> | scope: <path, glob or any> | topic: <short> | reason: <short>";

const isHeading = (r: Row): boolean =>
  !r.fenced && (r.text.startsWith("# ") || r.text.startsWith("## "));

const isDecidedHeading = (r: Row): boolean =>
  !r.fenced && /^## (Decided|Accepted) *$/.test(r.text.trimEnd());

/**
 * The parts of a scope: split at each comma that is not inside `{...}` or `[...]`.
 * A scope holds no backslash, so every bracket here is glob syntax.
 */
export function scopeParts(scope: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inClass = false;
  let part = "";
  for (const ch of scope) {
    if (inClass) {
      inClass = ch !== "]";
    } else if (ch === "[") {
      inClass = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
    }
    if (ch === "," && depth === 0 && !inClass) {
      parts.push(part);
      part = "";
    } else {
      part += ch;
    }
  }
  return [...parts, part];
}

const BACKSLASH =
  "the scope has a backslash: the tracker escapes * and _ outside a code span, so write the scope in backticks";

function partProblem(scope: string): string | null {
  if (scope === "") return "the scope has an empty part";
  if (scope.startsWith("/")) return "the scope starts with /";
  if (scope.split("/").includes("..")) return "the scope has a .. segment";
  try {
    new Bun.Glob(scope);
  } catch {
    return "the scope is not a valid glob";
  }
  return null;
}

function scopeProblem(scope: string): string | null {
  if (scope === "any") return null;
  if (/\s/.test(scope)) return "the scope has whitespace";
  if (scope.includes("\\")) return BACKSLASH;
  for (const part of scopeParts(scope)) {
    const bad = partProblem(part);
    if (bad !== null) return bad;
  }
  return null;
}

/** The entry on `text`, or what is wrong with it. */
function parseEntry(
  text: string,
  seen: ReadonlySet<string>,
): { entry: DecidedEntry } | { message: string } {
  const body = text.trimEnd().replace(/^[-*] /, "");
  const parts = body.split(" | ");
  const m = /^D([1-9]\d*)$/.exec(parts[0] ?? "");
  if (m === null) return { message: "not a decision entry" };
  const id = `D${m[1]}`;
  if (seen.has(id)) return { message: `duplicate id ${id}` };
  // A scope may stand in one code span, where the tracker does not escape its stars.
  const scope = parts[1]?.startsWith("scope: ")
    ? parts[1]
        .slice(7)
        .trim()
        .replace(/^`([^`]*)`$/, "$1")
    : null;
  if (scope === null) return { message: "missing scope: field" };
  const topic = parts[2]?.startsWith("topic: ") ? parts[2].slice(7).trim() : null;
  if (topic === null) return { message: "missing topic: field" };
  const rest = parts.slice(3).join(" | ");
  if (!rest.startsWith("reason: ")) return { message: "missing reason: field" };
  const reason = rest.slice(8).trim();
  if (scope === "") return { message: "empty scope" };
  if (topic === "") return { message: "empty topic" };
  if (reason === "") return { message: "empty reason" };
  const bad = scopeProblem(scope);
  if (bad !== null) return { message: bad };
  return { entry: { id, scope, topic, reason } };
}

type Numbered = { readonly line: number; readonly row: Row };

/**
 * The rows of the first section that starts at a row `isStart` accepts, and the rest of the
 * description after its end. The section ends at the next unfenced `# ` or `## ` line.
 */
function firstSection(
  all: readonly Row[],
  isStart: (r: Row) => boolean,
): { readonly body: Numbered[]; readonly after: Numbered[] } {
  const body: Numbered[] = [];
  const after: Numbered[] = [];
  let state: "before" | "in" | "after" = "before";
  for (const [i, row] of all.entries()) {
    const n = { line: i + 1, row };
    if (state === "before" && isStart(row)) state = "in";
    else if (state === "in" && !isHeading(row)) body.push(n);
    else if (state !== "before") {
      state = "after";
      after.push(n);
    }
  }
  return { body, after };
}

/**
 * The decisions in the card's `## Decided` (or `## Accepted`) section, or the first line that
 * is not an entry. A description with no such section gives no entries.
 */
export function parseDecided(description: string): Result<readonly DecidedEntry[], DecidedError> {
  const { body, after } = firstSection(rows(description), isDecidedHeading);
  const entries: DecidedEntry[] = [];
  const seen = new Set<string>();
  const second = after.find((n) => isDecidedHeading(n.row));
  for (const { line, row } of body) {
    if (!row.fenced && row.text.trim() === "") continue;
    const parsed = row.fenced
      ? { message: "not a decision entry (fence line)" }
      : parseEntry(row.text, seen);
    if ("message" in parsed) return err({ line, text: row.text, message: parsed.message });
    seen.add(parsed.entry.id);
    entries.push(parsed.entry);
  }
  if (second !== undefined) {
    return err({ line: second.line, text: second.row.text, message: "a second Decided section" });
  }
  return ok(entries);
}

/**
 * The unfenced lines of the card's `## Targets` section, in order; none when the card has no
 * such section. Prose and bullets both come back: the caller picks the target lines.
 */
export function targetsSection(description: string): string[] {
  const { body } = firstSection(
    rows(description),
    (r) => !r.fenced && /^## Targets *$/.test(r.text.trimEnd()),
  );
  return body.filter((n) => !n.row.fenced).map((n) => n.row.text);
}

/** The topic that marks a card as one that adds a store migration. */
const MIGRATION_TOPIC = "adds a store migration";

/** True when an entry's topic is exactly the marker; the phrase elsewhere never counts. */
export function addsStoreMigration(entries: readonly DecidedEntry[]): boolean {
  return entries.some((e) => e.topic === MIGRATION_TOPIC);
}

/** The first words of a topic that make a Decided entry a removal entry. */
const REMOVAL_WORDS = new Set([
  "remove",
  "removes",
  "delete",
  "deletes",
  "drop",
  "drops",
  "weaken",
  "weakens",
  "retire",
  "retires",
]);

/** The most names that one removal entry may take away. */
export const REMOVAL_MAX_NAMES = 5;

/** A removal entry read for its names and its two fields; `added` and `kept` are null when missing. */
export type Removal = {
  readonly entry: DecidedEntry;
  /** The backticked names of the topic and of the reason text, once each. */
  readonly names: readonly string[];
  /** `none`, or the commit ids of `added-by`; null when the field is missing. */
  readonly added: "none" | readonly string[] | null;
  /** Why `added-by` is not a list of commit ids or `none`; null when it is fine or missing. */
  readonly addedProblem: string | null;
  /** The text of `kept-by`; null when the field is missing. */
  readonly kept: string | null;
};

/** The entry's removal reading, or null when its topic does not start with a removal word. */
export function removalOf(entry: DecidedEntry): Removal | null {
  const first = entry.topic.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!REMOVAL_WORDS.has(first)) return null;
  const [text = "", ...fields] = entry.reason.split(" | ");
  const field = (name: string): string | null => {
    const hit = fields.find((f) => f.startsWith(`${name}: `));
    return hit === undefined ? null : hit.slice(name.length + 2).trim();
  };
  const names = [
    ...new Set(
      [...`${entry.topic} ${text}`.matchAll(/`([^`\n]+)`/g)]
        .map((m) => (m[1] ?? "").trim())
        .filter((n) => n !== ""),
    ),
  ];
  const addedText = field("added-by");
  let added: Removal["added"] = null;
  let addedProblem: string | null = null;
  if (addedText === "none") added = "none";
  else if (addedText !== null) {
    const ids = addedText.split(",").map((i) => i.trim());
    if (ids.every((i) => /^[0-9a-fA-F]{7,40}$/.test(i))) added = ids.map((i) => i.toLowerCase());
    else addedProblem = "added-by must be commit ids of 7 to 40 hex characters, or none";
  }
  return { entry, names, added, addedProblem, kept: field("kept-by") };
}

/** One line that names the line, the problem, the text and the form of an entry. */
export function describeDecidedError(e: DecidedError): string {
  return `malformed Decided section, line ${e.line}: ${e.message}: "${e.text}". Write one entry per line: ${FORM}`;
}

/** The criteria of a draft text as `{id, text}` items, in card order; none when it does not validate. */
export function criteriaItems(description: string): readonly Criterion[] {
  return draftRecords(description).map((c) => ({ id: `C${c.n}`, text: renderRecord(c) }));
}

/** The spawn refusal for a card with no numbered acceptance criteria, else null. Spawn and spec review share it. */
export function noCriteriaRefusal(card: string, description: string): string | null {
  const read = readCriteria(description);
  if (!read.ok)
    return `devd spawn: refused: card ${card} has a ${describeCriteriaError(read.error)}; nothing was created\n`;
  return read.value.length === 0
    ? `devd spawn: refused: card ${card} has no numbered acceptance criteria; nothing was created\n`
    : null;
}

/** The most seconds a card may add to the gate. */
const GATE_ADD_LIMIT_S = 5;

export type GateTimeProblem =
  | { readonly kind: "missing"; readonly file: string }
  | {
      readonly kind: "too-slow";
      readonly before: number;
      readonly after: number;
      readonly added: number;
    };

/** Whether `after` minus `before`, two decimal strings, is more than the limit; exact, no float. */
function addsMoreThanLimit(before: string, after: string): boolean {
  const digits = Math.max(before.split(".")[1]?.length ?? 0, after.split(".")[1]?.length ?? 0);
  const scaled = (t: string): bigint => {
    const [whole = "0", frac = ""] = t.split(".");
    return BigInt(whole + frac.padEnd(digits, "0"));
  };
  return scaled(after) - scaled(before) > BigInt(GATE_ADD_LIMIT_S) * 10n ** BigInt(digits);
}

const TEST_FILE_TOKEN = /(\.test|_test|\.spec|_spec)\.ts$/;
const GATE_LINE = /^before: ([0-9]+(?:\.[0-9]+)?) s, after: ([0-9]+(?:\.[0-9]+)?) s/;

/** The first test file that the card's `## Files` section names in backticks, or null. */
function testFileNamed(all: readonly Row[]): string | null {
  const files = firstSection(all, (r) => !r.fenced && /^## Files *$/.test(r.text.trimEnd()));
  for (const { row } of files.body) {
    if (row.fenced) continue;
    for (const m of row.text.matchAll(/`([^`\s]+)`/g)) {
      const token = m[1];
      if (token !== undefined && TEST_FILE_TOKEN.test(token)) return token;
    }
  }
  return null;
}

/**
 * The problem with the gate time that a card states, or null. A card that does not name a test
 * file in its `## Files` section is not checked.
 */
export function gateTimeCheck(description: string): GateTimeProblem | null {
  const all = rows(description);
  const file = testFileNamed(all);
  if (file === null) return null;
  const section = firstSection(all, (r) => !r.fenced && /^## Gate time *$/.test(r.text.trimEnd()));
  for (const { row } of section.body) {
    if (row.fenced) continue;
    const m = GATE_LINE.exec(row.text.trim());
    if (m?.[1] === undefined || m[2] === undefined) continue;
    const before = Number(m[1]);
    const after = Number(m[2]);
    const added = after - before;
    return addsMoreThanLimit(m[1], m[2]) ? { kind: "too-slow", before, after, added } : null;
  }
  return { kind: "missing", file };
}

export function describeGateTimeProblem(p: GateTimeProblem): string {
  if (p.kind === "missing") {
    return `refused spec-gate-time: the card changes test files (${p.file}) and states no gate time; add a "## Gate time" section with the line "before: <seconds> s, after: <seconds> s"`;
  }
  return `refused spec-gate-time: the card adds ${p.added.toFixed(1)} s to the gate (before ${p.before.toFixed(1)} s, after ${p.after.toFixed(1)} s); the limit is ${GATE_ADD_LIMIT_S} s; cut ${(p.added - GATE_ADD_LIMIT_S).toFixed(1)} s more in this card or split it`;
}

export type GateCriterionProblem = {
  readonly kind: "fixed-limit" | "no-main-time";
  readonly criterion: string;
};

const FIXED_LIMIT =
  /\b(?:under|within|below|less than|at most|no more than|<=?)\s+(?:the\s+)?300\s*(?:s|secs?|seconds)\b|\b300\s*(?:s|secs?|seconds)\s+(?:ceiling|limit)\b/i;
const GATE_WORD = /\bgate\b|test:gate/i;
/** A double-quoted span: an example that a criterion refuses is not a limit it sets. */
const QUOTED = /"[^"]*"/g;
const REQUIRES_REFUSAL = /\b(?:refus|reject|fails?\b)/i;
const PERCENT_OF_BUDGET = /within\s+10\s*(percent|%)/i;
const SENTENCE_BREAK = /(?<!\d)\.(?!\d)|;|\n\s*\n/;

/** Text between the key words: no comma or colon, except inside a parenthesis. */
const GAP = String.raw`(?:[^,:()]|\([^)]*\))*`;
/** One clause: the gate time of main, measured, under the same load. */
const MAIN_GATE_CLAUSE = new RegExp(
  String.raw`\bgate (?:time|total)\b${GAP}\bmain\b${GAP}\bmeasured\b${GAP}\bsame load\b|\bmain\b${GAP}\bgate (?:time|total)\b${GAP}\bmeasured\b${GAP}\bsame load\b|\bgate (?:time|total)\b[^.;]*?,\s*and\s+main\s+measured\b${GAP}\bsame load\b`,
  "is",
);

/** Whether the text states, in one clause, that the gate time of main was measured under the same load. */
function statesMainUnderSameLoad(text: string): boolean {
  return text.split(SENTENCE_BREAK).some((t) => MAIN_GATE_CLAUSE.test(t));
}

/**
 * The first acceptance criterion that sets a fixed 300 s gate limit, or that sets a gate time
 * within 10 percent of the budget when no criterion states main measured under the same load;
 * else null.
 */
export function gateCriterionCheck(description: string): GateCriterionProblem | null {
  const criteria = draftRecords(description).map((c) => ({ text: c.assert }));
  const mainStated = statesMainUnderSameLoad(description);
  for (const { text } of criteria) {
    if (!GATE_WORD.test(text)) continue;
    if (FIXED_LIMIT.test(REQUIRES_REFUSAL.test(text) ? text.replace(QUOTED, "") : text))
      return { kind: "fixed-limit", criterion: text };
    if (PERCENT_OF_BUDGET.test(text) && !mainStated) {
      return { kind: "no-main-time", criterion: text };
    }
  }
  return null;
}

export function describeGateCriterionProblem(p: GateCriterionProblem): string {
  const first = p.criterion.split("\n")[0] ?? "";
  const rule = `the gate criterion reads "the gate time measured on the card's branch is within 10 percent of the \`after\` value in \`## Gate time\`, and main measured under the same load is stated"`;
  if (p.kind === "fixed-limit") {
    return `refused spec-gate-criterion: a criterion names a fixed 300 s gate limit ("${first}"); ${rule}; never a fixed 300 s`;
  }
  return `refused spec-gate-criterion: a criterion sets a gate time within 10 percent but does not state main measured under the same load ("${first}"); ${rule}`;
}

/** The card class of a criteria count: 1 to 3, 4 to 10, 11 and more; 0 gives none. */
export function classOfCriteriaCount(count: number): CardClass | null {
  if (count <= 0) return null;
  if (count <= 3) return "1-3";
  return count <= 10 ? "4-10" : "11+";
}

/** The class of the card text, from the count of its numbered criteria; null without any. */
export function classOfCardText(description: string): CardClass | null {
  return classOfCriteriaCount(draftRecords(description).length);
}

export const CardType = z.enum(["doc", "config", "bug", "feature"]);
export type CardType = z.infer<typeof CardType>;
export const CardSize = z.enum(["small", "medium", "large"]);
export type CardSize = z.infer<typeof CardSize>;

const PATH_TOKEN = /(?:^|[^\w./-])((?:src|test|scripts|roles|docs|config)\/[\w./*{},@-]*[\w*}])/g;

/** The distinct repo paths the card's `## Files` section names: its touch list. */
export function touchListOf(description: string): string[] {
  const files = firstSection(
    rows(description),
    (r) => !r.fenced && /^## Files *$/.test(r.text.trimEnd()),
  );
  const found = new Set<string>();
  for (const { row } of files.body)
    for (const m of row.text.matchAll(PATH_TOKEN)) if (m[1] !== undefined) found.add(m[1]);
  return [...found];
}

/** The kinds of the card's criteria, in card order. */
export function criterionTagsOf(description: string): string[] {
  return draftRecords(description).map((c) => c.kind);
}

/** Proof-run criteria are long but mechanical: they add nothing to the size of a card. */
const PROOF_TAGS: ReadonlySet<string> = new Set(["post-deploy", "e2e"]);

/** The size of a card: its touch-list entries plus its criteria that are not proof runs. */
export function cardSizeCount(description: string): number {
  const plain = draftRecords(description).filter((c) => !PROOF_TAGS.has(c.kind));
  return touchListOf(description).length + plain.length;
}

/** The size class of a card text: small (up to 3), medium (4 to 10) or large (11 or more). */
export function cardSizeOf(description: string): CardSize {
  const n = cardSizeCount(description);
  if (n <= 3) return "small";
  return n <= 10 ? "medium" : "large";
}

const DOC_PATH = /\.(?:md|mdx|txt)$|^docs\/|^roles\//;
const CONFIG_PATH = /\.(?:json|ya?ml|toml|env|ini)$|^config\//;
const BUG_WORDS =
  /\b(?:fix(?:es|ed)?|bugs?|regress(?:ion|es)?|crash(?:es)?|broken|fail(?:s|ure|ures)?|overflow|leaks?|wrong)\b/i;

/** The text of the card's first `## Goal` section; empty when absent. */
function goalSection(description: string): string {
  const { body } = firstSection(rows(description), (r) => !r.fenced && /^## goal *$/i.test(r.text));
  return body.map((n) => n.row.text).join("\n");
}

/**
 * The type of a card, from its touch list and its title and goal: `doc` or `config` when
 * every named path is one, `bug` when the title or goal says a fault is fixed, else `feature`.
 */
export function cardTypeOf(title: string, description: string): CardType {
  const paths = touchListOf(description);
  if (paths.length > 0 && paths.every((p) => DOC_PATH.test(p))) return "doc";
  if (paths.length > 0 && paths.every((p) => CONFIG_PATH.test(p))) return "config";
  return BUG_WORDS.test(`${title}\n${goalSection(description)}`) ? "bug" : "feature";
}

export type OpenDecision = {
  readonly id: string;
  readonly who: "tl" | "em" | "owner";
  readonly topic: string;
  readonly needed: string;
  /** 1-based line in the description. */
  readonly line: number;
};

export type OpenDecisions = {
  /** False when the description has no `## Open decisions` section. */
  readonly present: boolean;
  /** True when the section holds the single line `none`. */
  readonly none: boolean;
  readonly lines: readonly OpenDecision[];
  /** One text per malformed line or section. */
  readonly problems: readonly string[];
};

const OPEN_FORM = "O<n> | who: tl|em|owner | topic: <short> | needed: <short>";
const isOpenHeading = (r: Row): boolean =>
  !r.fenced && /^## Open decisions *$/i.test(r.text.trimEnd());

function parseOpenLine(
  text: string,
  line: number,
  seen: ReadonlySet<string>,
): { line: OpenDecision } | { message: string } {
  const parts = text
    .trimEnd()
    .replace(/^[-*] /, "")
    .split(" | ");
  const m = /^O([1-9]\d*)$/.exec(parts[0] ?? "");
  if (m === null) return { message: "not an open decision line" };
  const id = `O${m[1]}`;
  if (seen.has(id)) return { message: `duplicate id ${id}` };
  const who = parts[1]?.startsWith("who: ") ? parts[1].slice(5).trim() : null;
  if (who === null) return { message: "missing who: field" };
  if (who !== "tl" && who !== "em" && who !== "owner")
    return { message: `who: must be tl, em or owner, not "${who}"` };
  const topic = parts[2]?.startsWith("topic: ") ? parts[2].slice(7).trim() : null;
  if (topic === null) return { message: "missing topic: field" };
  const rest = parts.slice(3).join(" | ");
  if (!rest.startsWith("needed: ")) return { message: "missing needed: field" };
  const needed = rest.slice(8).trim();
  if (topic === "") return { message: "empty topic" };
  if (needed === "") return { message: "empty needed" };
  return { line: { id, who, topic, needed, line } };
}

/** The card's `## Open decisions` section: its lines and what is wrong with it. */
export function parseOpenDecisions(description: string): OpenDecisions {
  const { body } = firstSection(rows(description), isOpenHeading);
  const present = rows(description).some(isOpenHeading);
  const lines: OpenDecision[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  let none = false;
  for (const { line, row } of body) {
    if (!row.fenced && row.text.trim() === "") continue;
    if (!row.fenced && row.text.trim() === "none") {
      none = true;
      continue;
    }
    const parsed = row.fenced
      ? { message: "not an open decision line (fence line)" }
      : parseOpenLine(row.text, line, seen);
    if ("message" in parsed) {
      problems.push(`malformed open decision, line ${line}: ${parsed.message}: "${row.text}"`);
      continue;
    }
    seen.add(parsed.line.id);
    lines.push(parsed.line);
  }
  if (none && lines.length > 0)
    problems.push('malformed open decisions: "none" stands with O lines; keep one or the other');
  if (present && !none && lines.length === 0 && problems.length === 0)
    problems.push('malformed open decisions: the section is empty; write O lines or "none"');
  return { present, none, lines, problems };
}

/**
 * The spec findings of the open-decisions rule, without a tag. Every card needs the section.
 */
export function openDecisionFindings(description: string): string[] {
  const parsed = parseOpenDecisions(description);
  const found: string[] = [];
  if (!parsed.present) {
    found.push(
      `missing "## Open decisions" section: list each decision the card still needs, as "${OPEN_FORM}", or write the single line "none"`,
    );
    return found;
  }
  found.push(...parsed.problems);
  for (const d of parsed.lines)
    if (d.who === "owner") found.push(`owner decision open: ${d.topic}`);
  return found;
}

/**
 * The description with open line `openId` moved into the Decided section as the next free `D`
 * line, its reason the owner's answer. An empty open section becomes `none`.
 */
export function closeOpenDecision(
  description: string,
  openId: string,
  answer: string,
): Result<string, string> {
  if (/[\r\n]/.test(answer)) return err("the answer must be one line");
  const open = parseOpenDecisions(description);
  const target = open.lines.find((d) => d.id === openId);
  if (target === undefined) return err(`the card has no open decision ${openId}`);
  const decided = parseDecided(description);
  if (!decided.ok) return err(describeDecidedError(decided.error));
  const next = Math.max(0, ...decided.value.map((e) => Number(e.id.slice(1)))) + 1;
  const entry = `D${next} | scope: any | topic: ${target.topic} | reason: ${answer.trim()}`;
  const all = description.split("\n");
  // The last open line leaves `none`, so the section is never empty.
  if (open.lines.length === 1) all[target.line - 1] = "none";
  else all.splice(target.line - 1, 1);
  return ok(withDecidedLine(all, entry));
}

/** The lines with `entry` added at the end of the Decided section, which is made when absent. */
function withDecidedLine(lines: string[], entry: string): string {
  const r = rows(lines.join("\n"));
  const start = r.findIndex(isDecidedHeading);
  if (start < 0) {
    const tail = lines.join("\n").trimEnd();
    return `${tail}\n\n## Decided\n\n${entry}\n`;
  }
  let end = start + 1;
  while (end < r.length && !(r[end]?.text.startsWith("#") && !r[end]?.fenced)) end += 1;
  let last = end - 1;
  while (last > start && r[last]?.text.trim() === "") last -= 1;
  const out = [...lines];
  out.splice(last + 1, 0, ...(last === start ? ["", entry] : [entry]));
  return out.join("\n");
}

/** The symptom of a fix card: one query that counts the failure, and today's number. */
export type Symptom = { readonly query: string; readonly today: number };

/** What `symptomOf` found: no symptom to read, a symptom, or what is wrong with the section. */
export type SymptomRead =
  | { readonly kind: "none" }
  | { readonly kind: "symptom"; readonly symptom: Symptom }
  | { readonly kind: "bad"; readonly message: string };

const FAILURE_LINE = /^\s*(?:[-*]\s+)?Class of failure:/;

const SYMPTOM_FORM =
  "## Symptom with two lines: `query: ` and one SELECT in backticks (it uses $now), then `today: ` and one whole number";

/**
 * The `## Symptom` section of a card text that holds a `Class of failure:` line. A text with no
 * such line is not read for a symptom: it gives `none`.
 */
export function symptomOf(description: string): SymptomRead {
  const all = rows(description);
  if (!all.some((r) => !r.fenced && FAILURE_LINE.test(r.text))) return { kind: "none" };
  const { body } = firstSection(all, (r) => !r.fenced && /^## Symptom *$/.test(r.text.trimEnd()));
  const lines = body
    .filter((n) => !n.row.fenced && n.row.text.trim() !== "")
    .map((n) => n.row.text);
  if (lines.length === 0)
    return {
      kind: "bad",
      message: `the card has a \`Class of failure:\` line and no symptom: add ${SYMPTOM_FORM}`,
    };
  const query = lines.length === 2 ? /^query: `([^`]+)`\s*$/.exec(lines[0] ?? "") : null;
  const today = lines.length === 2 ? /^today: (0|[1-9]\d*)\s*$/.exec(lines[1] ?? "") : null;
  if (query?.[1] === undefined || today?.[1] === undefined)
    return { kind: "bad", message: `the Symptom section is malformed: write ${SYMPTOM_FORM}` };
  return { kind: "symptom", symptom: { query: query[1].trim(), today: Number(today[1]) } };
}
