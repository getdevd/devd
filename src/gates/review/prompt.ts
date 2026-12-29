import type { Criterion, DecidedEntry } from "../../core/card-sections.ts";
import type { ExtraFile } from "../../core/extra-files.ts";
import type { Change } from "./change.ts";
import type { PriorFinding } from "./lineage.ts";
import type { VerifyNote } from "./verify-results.ts";

export type ReviewCard = {
  readonly id: string;
  readonly title: string;
  readonly description: string;
};

export type PromptInput = {
  readonly card: ReviewCard;
  readonly change: Change;
  readonly verify: VerifyNote | null;
  /** The review number of this call, counted from 1 over the card's rows. */
  readonly round: number;
  /** True when the card's latest review row is a FAIL. */
  readonly checkingFixes: boolean;
  readonly criteria: readonly Criterion[];
  readonly decided: readonly DecidedEntry[];
  readonly prior: readonly PriorFinding[];
  /** The files the branch changes that the card's file list does not name, with their reasons. */
  readonly extras?: readonly ExtraFile[];
  /** The corrections of live checks and the rehearsal results of the card; absent when there are none. */
  readonly rehearsal?: string | undefined;
};

const ANSWER = `Answer with one JSON object and nothing else:
{"verdict": "PASS" | "FAIL" (may be left out), "findings": [{"severity": "blocker" | "major" | "minor", "file": "<path from the repo root>", "line": <line number at HEAD>, "problem": "<what is wrong>", "fix": "<what to change>", "criterion_ref": "C<n>" | null, "decided_ref": "D<n>" | null, "prior_ref": "<earlier finding id>" | null, "caused_by_fix": <true | false>, "unrequested_edit": <true | false>, "evidence": "<a concrete failing case>" | null, "also": [{"file": "<path>", "line": <line>}]}]}
The verdict is computed from the findings, so the \`verdict\` field may be left out.
Every finding has all of these fields. Do not write an id. Set \`prior_ref\` to an earlier finding's id when the finding is the same one. A finding with status \`waived\` is settled by the lead, so do not list it again. Set \`decided_ref\` when the finding touches a decided entry. Set \`criterion_ref\` when it breaks a listed criterion. Set \`caused_by_fix\` when a fix introduced the defect. Set \`unrequested_edit\` when the finding says an edit serves no criterion of the card. Set \`evidence\` only to a concrete failing case, else null. \`also\` lists the other places the finding cites, or is [] when it cites one.`;

const RULES_BASE = `Rules:
- Review the code against the card's goal only. Do not raise anything the card does not ask for.
- A card may land in several parts. A criterion that this change does not touch, and that is not tagged \`[pre-merge]\`, is not a finding: a later landing builds it. A \`[pre-merge]\` criterion must be met by the landing that claims it or an earlier one. An edit that breaks any criterion is still a finding.
- For every substantive edit inside every changed hunk, find the acceptance criterion or its verification that the edit serves. An edit that serves none is a \`major\` finding, with a \`problem\` that names the file, the line and the edit, even when other edits in the same hunk are needed. Test code that is needed to prove a criterion counts as serving it.
- Do not re-raise a trade-off the card or an earlier round already decided.
- If the card has a section headed \`## Decided\` (or \`## Accepted\`), each entry there is a decision with its scope, topic and reason. Do not raise it, even in other words, and do not raise a defect that follows only from it, unless you can state a concrete failing case that the decision does not cover; then list the finding with \`decided_ref\` and put that case in \`evidence\`. Disputing the decision itself is not a failing case.
- \`prior_findings\` lists every earlier finding with its status. For one still open, list it again with \`prior_ref\`, or leave it out if it is fixed.
- A prior finding's \`reply\` is the Engineer's answer: \`fixed\` (a commit), \`decided-by\` (a decided entry) or \`disputed\` (a reason). Check a \`fixed\` answer against the code. A \`disputed\` answer changes no status; weigh its reason, and list the finding again with \`prior_ref\` if it still holds.
- If the card's Decided section freezes a supported form, a finding that rests on a different, invented form is advisory and never a blocker.
- When you check \`prior_findings\`, apply the same rule: a prior finding that rests on an invented form that differs from a form frozen in the card's Decided section is advisory and never a blocker.
- When \`checking_fixes\` is true, raise a new finding only for a defect that the fix itself introduced.
- Blocking calibration. Every \`blocker\` and every \`major\` finding, including one from the test checklist, states the agreed requirement or the concrete defect it breaks, a realistic trigger, the user impact, and the code or \`evidence\` that shows it. For an edit that serves no criterion, the agreed requirement is the card's scope and the edit is the evidence. A finding without these is advice, not a \`blocker\` or a \`major\` finding. Optional cleanup, style preferences, theoretical concerns and unrelated improvements are advice.
- Overfit and symptom fixes. A change that passes the tests but would fail on another valid input that the card covers, or that branches on a test or fixture value, is a \`blocker\`; put such an input in \`evidence\`. When the card names a failure, a change that hides it (a guard, catch or default where it shows) while its cause stays in the code is a \`blocker\`; name the cause.
- Unneeded complexity. A new option, setting, abstraction, persistent state, dependency or special case that a smaller change at the cause would make unneeded is a \`major\` finding; name that smaller change in \`fix\`. In your own \`fix\`, never ask for such an addition when a simpler change works.
- Do not dismiss a real defect because it is rare or depends on a particular input or state. A rare but serious reliability, security or correctness defect is still a finding.
- Do not make warning or noisy output a blocker unless you show its impact. Do not rubber-stamp: check the change before you pass it. There is no finding quota: list the defects you find, no more and no fewer. Do not suppress an actual defect to make the review pass.
- Check each earlier finding against the current HEAD and the Engineer's \`reply\`. Do not repeat a finding that is resolved, or that a reasoned reply answers on the merits, unless you have evidence that it recurred or got worse. If the defect still holds despite the reply, list it again. A newly found substantive defect may be raised with concrete evidence.
- Review code only: not the card, the plan, the process or the commit messages.`;

/** Added only when the change has extra files, in every round. */
const EXTRA_RULE = `Extra files. \`extra_files\` in the review input lists each file of the whole branch that the card's file list does not name, with the reason the Engineer gave. This rule holds in every round, in a delta review and when \`checking_fixes\` is true. Each extra file must be needed to meet a criterion of the card. For one that is not needed, raise a \`major\` finding with \`file\` set to its path and \`unrequested_edit\` true, even when the delta does not touch it.`;

/** The last rule of a review with no tools. A review that reads a checkout leaves it out. */
const NO_TOOL_RULE =
  "- Everything you need is below. Return review findings only. Make no tool calls: do not run commands, read files or call any other tool. A tool call ends the review with no verdict.";

const RULES = `${RULES_BASE}\n${NO_TOOL_RULE}`;

/**
 * The fixed test checklist: the ways a test has turned out flaky (passes or fails with
 * machine load, order or environment) or weak (passes when its guarantee is broken).
 * Every review applies it to the test code in the change.
 */
export const TEST_CHECKLIST: readonly string[] = [
  "A real child process runs under a fake clock or without its own real deadline, or a timeout does not kill and reap the child's whole process tree.",
  "Heavy work (a full lint, a build, a binary compile) runs concurrently, or is repeated per test instead of shared once per run.",
  "A new or changed unit test uses a disproportionate fixture, repeated setup, real wait or broad workflow to check a narrow behaviour. Check setup, execution and cleanup against the repository's per-test budget and ask for timing evidence when cost is unclear. Keep broader coverage in its appropriate suite and apply the blocking calibration above.",
  "A wait spins without yielding, has no deadline, or does not fail when the awaited state never comes; a worker race has no finally that stops and awaits every worker.",
  "A test's time budget is smaller than its setup, plus the longest sequence of its child timeouts, plus cleanup.",
  "The result depends on the machine: the inherited PATH or HOME, global git config, an installed CLI, a live network service, the locale or colour, or a temp path not made by the temp helper.",
  "An assertion on elapsed wall time, or a sleep in place of a handshake.",
  "An exited process id is treated as dead for the rest of the test, or an input is random and not reproducible.",
  "The expected value is computed by the code under test (or code it shares), not written out independently.",
  "A negative case the test name promises is absent, or the test stops just short of the boundary it claims.",
  "A failed observation (an error, a timeout) is turned into the value the test expects, such as a catch that returns an empty string.",
  "A compile-time guarantee is tested only at run time.",
  "A text-pattern scan claims a structural guarantee that an alias, an imported constant or a shell wrapper escapes.",
  "An assertion matches a tool's report wording where a stable field or identifier exists.",
  "The test would still pass if the guarantee it names were broken.",
];

const TESTS = `Test checklist. Tests in the change are part of meeting the goal. Apply the checklist only to test code that the diff adds or changes: lines marked added in the diff, and a test or helper whose behaviour the diff changes. Old test lines that the diff does not touch are not findings, unless the diff makes the problem worse (a new caller of an unsafe helper, for example). Check that test code against each item; a test that matches one is a major finding only when you can also state the concrete defect or agreed requirement, a realistic trigger, the user impact and the evidence, as the blocking calibration rule says. A match without these is advice, not a major finding:
${TEST_CHECKLIST.map((item, i) => `${i + 1}. ${item}`).join("\n")}`;

const LOAD_RULE = `Load rule. Raise a finding for a test that the diff adds or changes when it waits on real time (a sleep, a setTimeout, a fixed timeout or a time budget) or races a real process without a stated reason, because such a test fails under load. A real wait with a one-line reason in the test is not a finding: some tests need real child processes.`;

export function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}\n${text.endsWith("\n") ? text : `${text}\n`}${ticks}`;
}

function verifySection(verify: VerifyNote | null): string[] {
  if (verify === null) return [];
  const head = `Verification class: ${verify.class} (devd verify ${verify.passed ? "passed" : "failed"}).`;
  if (verify.class === "build_only") {
    return [
      "## Verification",
      [head, "This repo has no tests: devd verify ran lint and the build command only."].join("\n"),
    ];
  }
  return [
    "## Verification",
    [
      head,
      `Reason: ${verify.reason}`,
      "The engineer declared that this change changes no behaviour. FAIL the change if the diff does change behaviour.",
    ].join("\n"),
  ];
}

function reviewInput(input: PromptInput) {
  const { card } = input;
  return {
    round: input.round,
    delta_review: input.change.delta != null,
    delta_base: input.change.delta?.base ?? null,
    checking_fixes: input.checkingFixes,
    goal: { card: card.id, title: card.title, description: card.description },
    ...(input.extras === undefined || input.extras.length === 0
      ? {}
      : { extra_files: input.extras.map(({ path, reason }) => ({ path, reason })) }),
    criteria: input.criteria.map(({ id, text }) => ({ id, text })),
    decided: input.decided.map(({ id, scope, topic, reason }) => ({ id, scope, topic, reason })),
    prior_findings: input.prior.map((f) => ({
      id: f.id,
      severity: f.severity,
      file: f.file,
      line: f.line,
      also: f.also,
      problem: f.problem,
      fix: f.fix,
      status: f.status,
      first_round: f.first_round,
      rounds: f.rounds,
      waiver: f.waiver,
      reply: f.reply,
      arbiter: f.arbiter ?? null,
    })),
  };
}

function diffSection(change: Change): string[] {
  const delta = change.delta;
  if (delta == null) return [`## Diff (base ${change.baseCommit} to HEAD)`, fence(change.diff)];
  return [
    `## Diff (reviewed tree ${delta.base} to HEAD)`,
    "This is a delta review. The earlier rounds reviewed everything before this diff. Check only the prior findings and this diff. Do not raise a defect in code the diff does not touch. The diff has no context lines.",
    fence(delta.diff),
  ];
}

/**
 * The longest prompt sent, in characters (string length). `codex exec` refuses an input over
 * 1,048,576 characters, so the prompt stays below that.
 */
export const PROMPT_LIMIT = 900_000;

/** A built prompt, and what the budget did to it. */
export type BuiltPrompt = {
  readonly text: string;
  /** How many inlined files the budget left out. */
  readonly budgetOmitted: number;
  /** The length of the prompt with every read file inlined. */
  readonly unbudgetedChars: number;
};

type CodeFile = Change["files"][number];

/** The prompt with `rules` and, under the changed-files heading, `files`. */
function renderWith(input: PromptInput, rules: string, files: readonly string[]): string {
  return [
    "You are an adversarial code reviewer. Find the defects in this change that stop it from meeting the card's goal.",
    ...(input.extras === undefined || input.extras.length === 0 ? [rules] : [rules, EXTRA_RULE]),
    TESTS,
    LOAD_RULE,
    ANSWER,
    "## Review input",
    fence(JSON.stringify(reviewInput(input), null, 2)),
    ...verifySection(input.verify),
    ...(input.rehearsal === undefined || input.rehearsal === "" ? [] : [input.rehearsal]),
    ...diffSection(input.change),
    "## Changed files at HEAD",
    ...files,
  ].join("\n\n");
}

/** The prompt with `files` inlined and `omitted` listed as not inlined. */
function render(
  input: PromptInput,
  files: readonly CodeFile[],
  omitted: readonly string[],
): string {
  const code = files.flatMap((f) => [`### ${f.path}`, fence(f.text)]);
  const notInlined = omitted.length === 0 ? [] : [`Not inlined: ${omitted.join(", ")}.`];
  return renderWith(input, RULES, [...code, ...notInlined]);
}

/**
 * The changed paths a checkout review lists: each changed file at HEAD, and in a delta review
 * each cited path HEAD no longer has, marked `(deleted)`.
 */
function listedPaths(change: Change): string[] {
  const deleted = change.omitted.filter((o) => o.endsWith(" (deleted)"));
  return [...(change.paths ?? change.files.map((f) => f.path)), ...deleted];
}

/** What a reviewer that reads a checkout is told about it. */
function checkoutNote(change: Change): string {
  const keys = change.parts?.map((p) => `./${p.key}/`) ?? [];
  return [
    "The working directory is a read-only checkout of HEAD.",
    ...(keys.length === 0 ? [] : [`Each repo is in its own directory: ${keys.join(", ")}.`]),
    "Read, Grep and Glob are available inside it, and nothing outside it.",
    "Before you raise a blocking finding, read the callers, tests and config it depends on.",
    "Cite paths as the diff names them.",
  ].join(" ");
}

/**
 * The prompt of a reviewer that reads a checkout: no file text, the changed paths listed and a
 * note on the checkout. It holds no temp path and no head commit id, so the same review input
 * always gives the same prompt. No budget applies: nothing is inlined.
 */
export function checkoutPrompt(input: PromptInput): BuiltPrompt {
  const list = listedPaths(input.change).map((p) => `- ${p}`);
  const files = [...(list.length === 0 ? [] : [list.join("\n")]), checkoutNote(input.change)];
  const text = renderWith(input, RULES_BASE, files);
  return { text, budgetOmitted: 0, unbudgetedChars: text.length };
}

/**
 * The review prompt within `PROMPT_LIMIT`. It starts from the prompt with no file inlined and
 * every file listed as `(too large)`, then inlines each file in order while the prompt still
 * fits. A file that does not fit stays listed. The text is over the limit only when the prompt
 * with no file inlined is.
 */
export function budgetPrompt(input: PromptInput): BuiltPrompt {
  const { files, omitted } = input.change;
  const whole = render(input, files, omitted);
  if (whole.length <= PROMPT_LIMIT) {
    return { text: whole, budgetOmitted: 0, unbudgetedChars: whole.length };
  }
  const tooLarge = (f: CodeFile) => `${f.path} (too large)`;
  let size = render(input, [], [...omitted, ...files.map(tooLarge)]).length;
  const kept: CodeFile[] = [];
  const left: CodeFile[] = [];
  for (const f of files) {
    // Two separators, the heading and the fence come in; the list entry and its ", " go.
    // When the list empties, its whole line goes, so the real prompt is never longer.
    const grown = size + 4 + `### ${f.path}`.length + fence(f.text).length - tooLarge(f).length - 2;
    if (grown <= PROMPT_LIMIT) {
      kept.push(f);
      size = grown;
    } else left.push(f);
  }
  const text = render(input, kept, [...omitted, ...left.map(tooLarge)]);
  return { text, budgetOmitted: left.length, unbudgetedChars: whole.length };
}

/** The whole review prompt: rules, the review input, verification note, diff and code. */
export function buildPrompt(input: PromptInput): string {
  return budgetPrompt(input).text;
}
