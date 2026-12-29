import { createHash } from "node:crypto";
import {
  badCriteriaLines,
  describeBadLines,
  describeCriteriaError,
  readCriteria,
  renderRecord,
} from "../core/card-criteria.ts";
import { criteriaItems, parseDecided, removalOf } from "../core/card-sections.ts";
import { trackerIdOf } from "../core/ids.ts";
import { leadHolder } from "../core/stand-in.ts";
import type { BlockerRow, Store } from "../core/store.ts";

/** The longest a writer call may run (ms). A longer call counts as one failure of the groom. */
export const GROOM_WRITER_TIMEOUT_MS = 5 * 60_000;
/** A stored groom older than this (ms) ends as exit (c) when a tick finds it. */
export const GROOM_MAX_AGE_MS = 60 * 60_000;
/** The writer rounds one card may use. */
export const GROOM_WRITER_ROUNDS = 3;
/** No further writer try starts when the input tokens of one groom reach this number. */
export const GROOM_INPUT_TOKEN_LIMIT = 5_000_000;
/** The failures (reviewer error, writer error, failed save or move) one groom may use. */
export const GROOM_FAILURES = 3;
/** The changes of the stored text between a review and its move that one groom may see. */
export const GROOM_TEXT_CHANGES = 2;

/**
 * The size limit of a card text after an edit: 1.15 times the text before the edit, or 24000
 * characters, whichever is larger.
 */
const GROOM_CARD_BUDGET = { factor: 1.15, floor: 24_000 };

/** The most characters a groom may save for a card whose text is `before` characters long. */
export const groomCardBudget = (before: number): number =>
  Math.max(GROOM_CARD_BUDGET.floor, Math.floor(before * GROOM_CARD_BUDGET.factor));

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** What one groom review of a card gave back. */
export type GroomReview =
  | {
      readonly kind: "PASS" | "FAIL";
      readonly round: number;
      readonly findings: string;
      readonly sha: string;
      /** The tokens of the stored round row and the cost the reviewer reported for the call. */
      readonly tokens?: { readonly input: number; readonly output: number };
      readonly cost?: number;
    }
  | { readonly kind: "capped" }
  /** The review exited 6: its provider is at a usage limit. A wait, not a failure. */
  | { readonly kind: "limited"; readonly reason: string }
  | { readonly kind: "error"; readonly reason: string };

/** The input of one writer call: nothing but these three things. */
export type WriterInput = {
  readonly title: string;
  readonly text: string;
  readonly findings: string;
  readonly files: readonly { readonly path: string; readonly text: string }[];
  /** Why the last output of the writer was discarded; empty when none was. */
  readonly discarded?: string;
};

/** The one-shot calls a groom makes. Each is a seam; the tick builds the real ones. */
export type GroomSeams = {
  /** The spec review of the stored card text, as `devd review spec --card <id>` makes it. */
  readonly review: (card: string, project: string) => Promise<GroomReview>;
  /** Reads the findings of a FAIL: does the card hold two goals, or ask a question about its goal. */
  readonly classify: (
    findings: string,
    project: string,
  ) => Promise<
    | {
        readonly ok: true;
        readonly twoGoals: boolean;
        readonly goalQuestion: boolean;
        readonly usage?: Usage;
      }
    | { readonly ok: false; readonly reason: string; readonly limited?: boolean }
  >;
  /** The one writer call: no tool, no session, no other card. */
  readonly write: (
    input: WriterInput,
    project: string,
  ) => Promise<
    | { readonly ok: true; readonly title: string; readonly text: string; readonly usage?: Usage }
    | { readonly ok: false; readonly reason: string; readonly limited?: boolean }
  >;
  /** The text of a file of the project's repo at its default branch; null when it has none. */
  readonly readFile: (project: string, path: string) => Promise<string | null>;
};

/** The tokens and cost of one model call. */
export type Usage = {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cost_usd: number;
};

/** A groom in progress: the one record of a project's groom, newest event wins. */
export type GroomState = {
  project: string;
  card: string;
  /** The sha of the card text the groom last saw or saved. */
  sha: string;
  started_at: number;
  writer_rounds: number;
  failures: number;
  /** Text changes made by others between a review and its move. */
  changes: number;
  reviews: number;
  writers: number;
  classifies: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  status: "open" | "closed";
  /** `review`: the stored text needs a review. `write`: the findings of a FAIL wait for a writer. */
  phase: "review" | "write";
  /** The findings of the FAIL that the next writer round works from. */
  findings: string;
  /** How the groom began: from a Backlog pick, a repair blocker, or the stored failed review of a card. */
  origin: "backlog" | "repair" | "failed" | "todo";
  /** Why the last writer output was discarded; the next writer call gets it. */
  discarded: string;
  /** The card was in Todo at the pick; every edit sends it to the Backlog, so a PASS returns it. */
  todo: boolean;
  /** The card key of the store (spec reviews and card edits use it); absent in an older record. */
  card_key?: string;
};

const stateKey = (project: string): string => `groom:${project}`;
// The groom keeps its records under the tracker id; the spec review names a card by its key.
const exitKey = (card: string): string => `groom-exit:${trackerIdOf(card)}`;

/** The newest groom record of the project; null when it never groomed. */
export function readGroom(store: Store, project: string): GroomState | null {
  const last = store.eventsWithKey("groom.state", stateKey(project)).at(-1);
  if (last === undefined) return null;
  const d = last.data;
  const n = (v: unknown): number => (typeof v === "number" ? v : 0);
  if (typeof d.card !== "string" || typeof d.sha !== "string") return null;
  return {
    project,
    card: d.card,
    sha: d.sha,
    started_at: n(d.started_at),
    writer_rounds: n(d.writer_rounds),
    failures: n(d.failures),
    changes: n(d.changes),
    reviews: n(d.reviews),
    writers: n(d.writers),
    classifies: n(d.classifies),
    input_tokens: n(d.input_tokens),
    output_tokens: n(d.output_tokens),
    cost_usd: n(d.cost_usd),
    status: d.status === "closed" ? "closed" : "open",
    phase: d.phase === "write" ? "write" : "review",
    findings: typeof d.findings === "string" ? d.findings : "",
    origin:
      d.origin === "repair" || d.origin === "failed" || d.origin === "todo" ? d.origin : "backlog",
    discarded: typeof d.discarded === "string" ? d.discarded : "",
    todo: d.todo === true,
    ...(typeof d.card_key === "string" ? { card_key: d.card_key } : {}),
  };
}

/** Stores the groom record. */
export function writeGroom(store: Store, state: GroomState): void {
  const { project, ...rest } = state;
  store.appendEvent("groom.state", { key: stateKey(project), ...rest });
}

/** True when the project has a groom that is open. */
export function groomOpen(store: Store, project: string): boolean {
  return readGroom(store, project)?.status === "open";
}

/** The kinds of exit a groom ends with. */
export type GroomExit =
  | "split"
  | "goal-question"
  | "spec-cap"
  | "refused"
  | "goal-change"
  | "owner-decision"
  | "token-limit";

/**
 * True when the card has an exit record for the text of this sha. A `refused` exit also holds
 * the number of the stored card state, and ends only while that number is the same.
 */
export function exitedFor(store: Store, card: string, sha: string, state?: number): boolean {
  return store
    .eventsWithKey("groom.exit", exitKey(card))
    .some((e) => e.data.sha === sha && (e.data.exit !== "refused" || e.data.state === state));
}

/** Stores the exit record of a card text. */
export function recordExit(
  store: Store,
  card: string,
  key: string,
  sha: string,
  exit: GroomExit,
  message: number,
  state: number | null = null,
): void {
  // The round of the newest spec review tells a later pick which hand overs came after a PASS.
  const round = store.specReviewsForCard(key).at(-1)?.round ?? 0;
  store.appendEvent("groom.exit", { key: exitKey(card), sha, exit, message, state, round });
}

/**
 * True when the card was handed to the tech lead since its latest PASS of the spec review: the
 * groom corrects it no more until a review of it passes.
 */
export function handedOver(store: Store, card: string): boolean {
  const rows = store.specReviewsForCard(card);
  const pass = rows.findLast((r) => r.verdict === "PASS")?.round ?? 0;
  return store
    .eventsWithKey("groom.exit", exitKey(card))
    .some((e) => typeof e.data.round === "number" && e.data.round >= pass);
}

/** The shas of the card texts that the groom saved as corrections. */
export function correctionShas(store: Store, card: string): Set<string> {
  return new Set(
    store
      .eventsWithKey("groom.step", `groom-step:${trackerIdOf(card)}`)
      .filter((e) => e.data.step === "save" && typeof e.data.sha === "string")
      .map((e) => String(e.data.sha)),
  );
}

/**
 * The rounds of the groom's own reviews of a correction, each with the number of hand overs
 * before it. A later review of the same text by someone else is not in the list.
 */
function correctionReviewRounds(
  store: Store,
  card: string,
): { readonly round: number; readonly segment: number; readonly current: boolean }[] {
  const saved = correctionShas(store, card);
  const exits = store
    .eventsWithKey("groom.exit", exitKey(card))
    .map((e) => (typeof e.data.round === "number" ? e.data.round : 0));
  return store
    .eventsWithKey("groom.step", `groom-step:${trackerIdOf(card)}`)
    .filter(
      (e) =>
        e.data.step === "review" &&
        typeof e.data.round === "number" &&
        typeof e.data.sha === "string" &&
        saved.has(e.data.sha),
    )
    .map((e) => Number(e.data.round))
    .map((round) => {
      const segment = exits.filter((x) => x < round).length;
      return { round, segment, current: segment === exits.length };
    });
}

/** The rounds of the groom's own reviews that the cap leaves out: the first three between two hand overs. */
export function exemptCorrectionRounds(store: Store, card: string): number[] {
  const seen = new Map<number, number>();
  return correctionReviewRounds(store, card)
    .filter(({ segment }) => {
      const n = (seen.get(segment) ?? 0) + 1;
      seen.set(segment, n);
      return n <= GROOM_CORRECTION_REVIEWS;
    })
    .map((r) => r.round);
}

/** The groom's own reviews since the last hand over; three of them are allowed. */
export function correctionRounds(store: Store, card: string): number[] {
  return correctionReviewRounds(store, card)
    .filter((r) => r.current)
    .map((r) => r.round)
    .slice(0, GROOM_CORRECTION_REVIEWS);
}

/** The most reviews of devd's own corrections that the cap leaves out between two hand overs. */
export const GROOM_CORRECTION_REVIEWS = 3;

/** The spend of a finished groom: one event per card. */
export function recordSpend(store: Store, state: GroomState, outcome: string): void {
  store.appendEvent("groom.spend", {
    key: `groom-spend:${state.card}`,
    card: state.card,
    outcome,
    reviews: state.reviews,
    writers: state.writers,
    classifies: state.classifies,
    input_tokens: state.input_tokens,
    output_tokens: state.output_tokens,
    cost_usd: state.cost_usd,
  });
}

/**
 * True when the blocker asks for a card edit that the writer can make: an open spec review
 * blocker of the TL that no TL has been given yet. `spec-review.symptom` needs a live query and
 * `spec-review.cap` needs a decision, so both stay with the TL.
 */
export function repairable(
  b: BlockerRow,
  project: string,
  standIn: readonly string[] = [],
): boolean {
  const holder = leadHolder(standIn, project);
  return (
    b.state === "open" &&
    b.project === project &&
    b.remedy_kind === "card-edit" &&
    b.cause.startsWith("spec-review.") &&
    b.cause !== "spec-review.symptom" &&
    b.cause !== "spec-review.cap" &&
    // A blocker that the TL holds and was not sent stays repairable on any install.
    ((b.owner === `tl:${project}` && b.tl_deliveries === 0) ||
      (holder === "em" && b.owner === "em" && b.em_deliveries === 0))
  );
}

// ---- output checks -------------------------------------------------------------------------

/** The lines under the heading `## <name>`, up to the next heading of level one or two. */
function sectionText(text: string, name: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trimEnd() === `## ${name}`);
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,2} /.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
}

/** The goal of a card: the text under `## What`, or under `## Goal` when the card has no `## What`. */
function goalOf(text: string): string {
  const what = sectionText(text, "What");
  return what !== "" ? what : sectionText(text, "Goal");
}

/** The quoted parts of a finding: text in backticks or double quotes. */
function quotes(findings: string): string[] {
  const found: string[] = [];
  for (const m of findings.matchAll(/`([^`\n]+)`|"([^"\n]+)"/g)) found.push(m[1] ?? m[2] ?? "");
  return found.filter((q) => q.trim().length >= 6);
}

/** True when a finding names `part` by quoting a piece of it. */
function quotesPart(findings: string, part: string): boolean {
  return quotes(findings).some((q) => part.includes(q.trim()));
}

/** True when a finding names the numbered criterion `n` (by `C<n>` or `criterion <n>`) or quotes it. */
function namesCriterion(findings: string, n: number, text: string): boolean {
  return (
    new RegExp(`\\b(?:C|criterion\\s+)${n}\\b`, "i").test(findings) ||
    inRange(findings, n) ||
    quotesPart(findings, text)
  );
}

/** True when a finding writes a range of criteria, such as `C2–C5` or `C2 to C5`, that holds `n`. */
function inRange(findings: string, n: number): boolean {
  for (const m of findings.matchAll(
    /\b(?:C|criteria\s+|criterion\s+)(\d+)\s*(?:[-\u2010-\u2015\u2212]|\bto\b)\s*(?:C|criterion\s+)?(\d+)\b/gi,
  )) {
    const [from, to] = [Number(m[1]), Number(m[2])];
    if (from <= n && n <= to) return true;
  }
  return false;
}

/** Why a changed `D<n>` line may not be saved, or null: a finding names it by its id or quotes it. */
function decidedRefusal(before: string, after: string, findings: string): string | null {
  const decided = (text: string): Map<string, string> => {
    const parsed = parseDecided(text);
    return new Map(
      parsed.ok ? parsed.value.map((e) => [e.id, `${e.scope}|${e.topic}|${e.reason}`]) : [],
    );
  };
  const lineOf = (id: string): string =>
    before.split("\n").find((l) => l.startsWith(`${id} |`)) ?? "";
  const now = decided(after);
  for (const [id, line] of decided(before)) {
    if (
      now.get(id) !== line &&
      !new RegExp(`\\b${id}\\b`).test(findings) &&
      !quotesPart(findings, lineOf(id))
    )
      return `${id} changed and no finding names it`;
  }
  return null;
}

/**
 * The new text with the old line put back for each `D<n>` or `C<n>` line that changed, that still
 * has its number in the new text and that no finding names. A part that is absent stays absent:
 * `editRefusal` discards that text. The title and the goal are not touched.
 */
export function restoreUnnamedParts(before: string, after: string, findings: string): string {
  const old = new Map<string, string>();
  for (const l of before.split("\n")) {
    const id = /^([DC]\d+) \|/.exec(l)?.[1];
    if (id !== undefined && !old.has(id)) old.set(id, l);
  }
  const seen = new Set<string>();
  return after
    .split("\n")
    .map((l) => {
      const id = /^([DC]\d+) \|/.exec(l)?.[1];
      if (id === undefined || seen.has(id)) return l;
      seen.add(id);
      const was = old.get(id);
      if (was === undefined || was === l) return l;
      const named =
        id.startsWith("D") && new RegExp(`\\b${id}\\b`).test(findings)
          ? true
          : id.startsWith("C")
            ? namesCriterion(findings, Number(id.slice(1)), was)
            : quotesPart(findings, was);
      return named ? l : was;
    })
    .join("\n");
}

/** Every bad criterion line with all its faults; `first` when the lines show none. */
function criteriaRefusal(text: string, first: string): string {
  const bad = badCriteriaLines(text);
  return bad.length > 0 ? describeBadLines(bad) : first;
}

/**
 * Why an edit may not be saved, or null when every check passes. `before` is the stored card;
 * `after` is the writer's output. Checks that code makes: a card text (a goal and numbered
 * criteria), the size limit, and the parts a finding must name before they change: the title,
 * the goal (the text under `## What`), every `D<n>` line and each criterion.
 */
export function editRefusal(
  before: { readonly title: string; readonly text: string },
  after: { readonly title: string; readonly text: string },
  findings: string,
  numbersChecked = false,
): string | null {
  if (after.text.trim() === "") return "the output is empty";
  const goal = goalOf(after.text);
  const read = readCriteria(after.text);
  if (!read.ok) return criteriaRefusal(after.text, describeCriteriaError(read.error));
  const criteria = read.value.map((c) => ({ id: `C${c.n}`, text: renderRecord(c) }));
  if (goal === "" || criteria.length === 0) return "the output is not a card text";
  if (after.text.length > groomCardBudget(before.text.length))
    return `the text is over the size limit (${groomCardBudget(before.text.length)} characters)`;
  if (after.title !== before.title && !quotesPart(findings, before.title))
    return "the title changed and no finding names it";
  const oldGoal = goalOf(before.text);
  // A stored card with no goal section may gain one: that is no change of a goal.
  if (oldGoal !== "" && goal !== oldGoal && !quotesPart(findings, oldGoal))
    return "the goal changed and no finding names it";
  const lines = decidedRefusal(before.text, after.text, findings);
  if (lines !== null) return lines;
  // Each criterion that is not kept as it was, replaced or removed, must be named by a finding.
  const old = numbersChecked ? [] : criteriaItems(before.text);
  const kept = new Set(criteria.map((c) => c.text.trim()));
  for (const [i, c] of old.entries())
    if (!kept.has(c.text.trim()) && !namesCriterion(findings, i + 1, c.text))
      return `criterion ${i + 1} was removed or replaced and no finding names it`;
  return null;
}

/** A line of the Decided section that names the owner in its topic or reason. */
const OWNER_WORD = /\bowner\b/i;

/** A card with no Open decisions section may get one that says `none`; any other change is refused. */
function openDecisionsChanged(before: string, after: string): boolean {
  const was = sectionText(before, "Open decisions");
  const now = sectionText(after, "Open decisions");
  return was !== now && !(was === "" && now.toLowerCase() === "none");
}

/**
 * Why a correction may not be saved however a finding reads, or null. `goal` is true when the
 * output changes the title or the goal: devd hands the card over at once. The other reasons
 * discard the output and count as a try. It compares the card before and after: the title, the
 * goal, the Open decisions section, each owner `D<n>` line, the removal entries and their
 * `kept-by` text.
 */
export function correctionRefusal(
  before: { readonly title: string; readonly text: string },
  after: { readonly title: string; readonly text: string },
): { readonly reason: string; readonly goal: boolean } | null {
  if (after.title !== before.title)
    return { reason: "the title changed; a correction keeps it", goal: true };
  // An output with no goal section is no card text; `editRefusal` names that as a plain discard.
  if (goalOf(after.text) === "") return null;
  // A stored card with no goal section may gain one: that is no change of a goal.
  if (goalOf(before.text) !== "" && goalOf(after.text) !== goalOf(before.text))
    return { reason: "the goal changed; a correction keeps it", goal: true };
  if (openDecisionsChanged(before.text, after.text))
    return { reason: "the Open decisions section changed", goal: false };
  return decidedCorrectionRefusal(before.text, after.text);
}

type DecidedLine = { id: string; scope: string; topic: string; reason: string };

/** The refusal of a correction by its `D<n>` lines: owner lines, `kept-by` text and removal entries. */
function decidedCorrectionRefusal(
  before: string,
  after: string,
): { readonly reason: string; readonly goal: boolean } | null {
  const was = parseDecided(before);
  if (!was.ok) return null;
  const parsed = parseDecided(after);
  const now: readonly DecidedLine[] = parsed.ok ? parsed.value : [];
  const next = new Map(now.map((e) => [e.id, e]));
  const line = (e: DecidedLine): string => `${e.scope}|${e.topic}|${e.reason}`;
  const reason = (r: string) => ({ reason: r, goal: false });
  for (const e of was.value) {
    const same = next.get(e.id);
    const ownerChanged =
      OWNER_WORD.test(`${e.topic} ${e.reason}`) && (same === undefined || line(same) !== line(e));
    if (ownerChanged) return reason(`the owner line ${e.id} changed`);
    const kept = removalOf(e)?.kept ?? null;
    if (kept !== null && (same === undefined || removalOf(same)?.kept !== kept))
      return reason(`the kept-by text of ${e.id} was taken away`);
  }
  const old = new Map(was.value.map((e) => [e.id, e]));
  const added = now.find((e) => {
    const prior = old.get(e.id);
    return removalOf(e) !== null && (prior === undefined || removalOf(prior) === null);
  });
  return added === undefined ? null : reason(`${added.id} adds a removal entry`);
}

const RECORD_LINE = /^(?:- )?C(\d+) \| /;

/** The criterion numbers that the record lines of a text hold, in order, gaps and repeats kept. */
function recordNumbers(text: string): number[] {
  return text.split("\n").flatMap((l) => {
    const n = RECORD_LINE.exec(l)?.[1];
    return n === undefined ? [] : [Number(n)];
  });
}

/** A reference to a criterion or to two ends of a range, such as `C4`, `criterion 4` or `C2 to C4`. */
const CRITERION_REF =
  /(\bC|\bcriteri(?:on|a)\s+)(\d+)\b(?:(\s*(?:[-\u2010-\u2015\u2212]\s*(?:C|criterion\s+)?|to\s+(?:C|criterion\s+)))(\d+)\b)?/gi;

/**
 * The text with each criterion number outside backticks changed by `map`. A number in `gone` has
 * no new number: `strict` returns it as `bad`, with the line it stands in; otherwise it stays.
 */
function renumber(
  text: string,
  map: ReadonlyMap<number, number>,
  gone: ReadonlySet<number>,
  strict: boolean,
): { readonly text: string; readonly bad: { readonly label: string; readonly n: number } | null } {
  let bad: { label: string; n: number } | null = null;
  let heading = "the text";
  const out = text.split("\n").map((line) => {
    if (/^#{1,6}\s/.test(line)) heading = `the section "${line.replace(/^#+\s*/, "").trim()}"`;
    const label = /^(?:- )?([CD]\d+) \| /.exec(line)?.[1] ?? heading;
    const swap = (n: string): string => {
      const v = Number(n);
      if (gone.has(v) && strict && bad === null) bad = { label, n: v };
      return String(map.get(v) ?? v);
    };
    return line
      .split(/(`[^`\n]*`)/)
      .map((part, i) =>
        i % 2 === 1
          ? part
          : part.replace(CRITERION_REF, (_m, a: string, n1: string, sep?: string, n2?: string) =>
              sep === undefined || n2 === undefined
                ? `${a}${swap(n1)}`
                : `${a}${swap(n1)}${sep}${swap(n2)}`,
            ),
      )
      .join("");
  });
  return { text: out.join("\n"), bad };
}

type Text = { readonly title: string; readonly text: string };

/**
 * A writer output whose criterion numbers have a gap, because it removed a criterion. Returns
 * the output with the criteria numbered from 1 again, the stored card in the same numbering, and
 * a refusal when the numbers or a reference are wrong. Null when the numbers have no gap.
 */
function dropCriteria(
  findings: string,
  before: Text,
  after: Text,
): { readonly refusal: string } | { readonly after: Text; readonly before: Text } | null {
  const nums = recordNumbers(after.text);
  const stored = criteriaItems(before.text).map((c) => Number(c.id.slice(1)));
  // The last criteria may go with no gap: then the numbers are whole but fewer than the stored ones.
  if (nums.every((n, i) => n === i + 1) && nums.length >= stored.length) return null;
  if (nums.some((n, i) => !stored.includes(n) || (i > 0 && n <= (nums[i - 1] ?? 0))))
    return {
      refusal:
        "the criterion numbers must rise and each must be a number of the stored card; a new criterion has no place in a gap",
    };
  const oldLine = new Map<number, string>();
  for (const l of before.text.split("\n")) {
    const n = RECORD_LINE.exec(l)?.[1];
    if (n !== undefined && !oldLine.has(Number(n))) oldLine.set(Number(n), l.trim());
  }
  const newLines = new Set(after.text.split("\n").map((l) => l.trim()));
  for (const n of stored) {
    const was = oldLine.get(n) ?? "";
    if (!newLines.has(was) && !namesCriterion(findings, n, was))
      return { refusal: `criterion ${n} was removed or replaced and no finding names it` };
  }
  const map = new Map(nums.map((n, i) => [n, i + 1]));
  const gone = new Set(stored.filter((n) => !map.has(n)));
  const now = renumber(after.text, map, gone, true);
  if (now.bad !== null)
    return {
      refusal: `${now.bad.label} refers to C${now.bad.n}, which was removed`,
    };
  const kept = before.text
    .split("\n")
    .filter((l) => !gone.has(Number(RECORD_LINE.exec(l)?.[1] ?? 0)))
    .join("\n");
  return {
    after: { title: after.title, text: now.text },
    before: { title: before.title, text: renumber(kept, map, gone, false).text },
  };
}

/**
 * The verdict on one writer output: the text with the unnamed parts put back, and why that text
 * may not be saved, or null. `goal` is true for a change of the title or the goal. A text that
 * equals the stored one is refused as unchanged.
 */
export function outputVerdict(
  findings: string,
  before: { readonly title: string; readonly text: string },
  written: { readonly title: string; readonly text: string },
): {
  readonly after: { readonly title: string; readonly text: string };
  readonly found: { readonly reason: string; readonly goal: boolean } | null;
} {
  const restored = {
    title: written.title,
    text: restoreUnnamedParts(before.text, written.text, findings),
  };
  const dropped = dropCriteria(findings, before, restored);
  if (dropped !== null && "refusal" in dropped)
    return { after: restored, found: { reason: dropped.refusal, goal: false } };
  // The stored card and the output in one numbering: a removed criterion leaves no gap.
  const after = dropped === null ? restored : dropped.after;
  const base = dropped === null ? before : dropped.before;
  // A correction of a stored failed review keeps the title, the goal and the parts of the owner.
  const kept = correctionRefusal(base, after);
  if (kept !== null) return { after, found: kept };
  const reason = editRefusal(base, after, findings, dropped !== null);
  if (reason !== null) return { after, found: { reason, goal: false } };
  const same = before.title === after.title && before.text === after.text;
  return { after, found: same ? { reason: "the text is unchanged", goal: false } : null };
}
