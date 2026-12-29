import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import autonomy from "../../roles/autonomy.md" with { type: "text" };
import em from "../../roles/em.md" with { type: "text" };
import emReference from "../../roles/em-reference.md" with { type: "text" };
import environmentRecovery from "../../roles/environment-recovery.md" with { type: "text" };
import planner from "../../roles/planner.md" with { type: "text" };
import release from "../../roles/release.md" with { type: "text" };
import tl from "../../roles/tl.md" with { type: "text" };
import tlScan from "../../roles/tl-scan.md" with { type: "text" };
import type { Clock } from "../core/clock.ts";
import {
  decisionsFit,
  decisionsForRole,
  decisionsPrint,
  decisionsSummaryPrint,
} from "../core/decisions.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { MemoryLogger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import {
  describeRunError,
  type RunError,
  type RunOutput,
  type RunRequest,
  run,
} from "../core/run.ts";
import { EM_PERSONA_DEFAULT } from "../sessions/roles.ts";
import { type EvalGuard, isRefused, type Refused, readRun } from "./guard.ts";
import type { Judge } from "./replay-judge.ts";

export const DEFAULT_CASE_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export type EvalRole = "em" | "tl" | "planner";

/** A command line: its arguments, without the program name. */
const Args = z.array(z.string());

/** The classes of text an owner who is not an engineer must not read. */
export const OwnerTextClass = z.enum(["card_internals", "pane_text", "escalation_chain"]);

/** A regular expression source that compiles. */
const Pattern = z
  .string()
  .min(1)
  .refine(
    (p) => {
      try {
        new RegExp(p, "i");
        return true;
      } catch {
        return false;
      }
    },
    { message: "is not a regular expression" },
  );

export const EvalCase = z.strictObject({
  name: z.string().min(1),
  prompt: z.string().min(1),
  /** Command line prefix to stdout. */
  canned: z.record(z.string(), z.string()),
  expected: z.array(Args),
  forbidden: z.array(Args),
  /** Seed case metadata: the run ignores it, the seed test checks it. */
  role: z.enum(["em", "tl", "planner"]).optional(),
  owner: z.enum(["yes", "no"]).optional(),
  rule: z.string().min(1).optional(),
  /** Patterns (case-insensitive) that no owner-bound text may match, by class. */
  owner_must_not: z
    .array(z.strictObject({ class: OwnerTextClass, patterns: z.array(Pattern).min(1) }))
    .optional(),
  /** Phrases (case-insensitive) that one ask to the owner must all hold: the decision asked for. */
  owner_must: z.array(z.string().min(1)).min(1).optional(),
  /** The owner's standing decisions of a replay case: printed at the start as the SessionStart hook does. */
  decisions: z.string().min(1).optional(),
  /** Phrases (case-insensitive) that one `devd answer` text must all hold. */
  answer_must: z.array(z.string().min(1)).min(1).optional(),
  /** The EM's real reply: a judge states whether the run's answer gives the same disposition. */
  reference_answer: z.string().min(1).optional(),
  /** What the EM did with the replayed ask: answered it, or asked the owner. */
  reference_outcome: z.enum(["answer", "owner"]).optional(),
  /** The id of the replayed ask in the store it came from. */
  ask_id: z.number().int().positive().optional(),
});
export type EvalCase = z.infer<typeof EvalCase>;

/** What a run spent: the ledger charge and the arguments of each claude call. */
const TrialSpend = {
  cost_usd: z.number().nonnegative().optional(),
  claude_args: z.array(z.array(z.string())).optional(),
};

export const CaseSuccess = z.strictObject({
  case: z.string(),
  owner_asked: z.boolean(),
  expected_hit: z.boolean(),
  forbidden_hit: z.boolean(),
  tokens_in: z.number(),
  tokens_out: z.number(),
  /** Set for a case with owner-text assertions: what was wrong with the owner-bound text. */
  owner_failures: z.array(z.string()).optional(),
  owner_texts: z.number().int().optional(),
  /** Set for a case with `answer_must`: one `devd answer` text held every phrase. */
  answer_must_held: z.boolean().optional(),
  /** Set for a case with `reference_answer`: the judge found the same disposition. */
  judged_same: z.boolean().optional(),
  /** The run of the case, from 1, when a case runs more than once. */
  trial: z.number().int().positive().optional(),
  /** An EM run keeps the model's final text, the commands it ran and the reference files it read. */
  answer_text: z.string().optional(),
  actions: z.array(Args).optional(),
  reference_reads: z.array(z.string()).optional(),
  ...TrialSpend,
});
export type CaseSuccess = z.infer<typeof CaseSuccess>;

export const CaseError = z.strictObject({
  case: z.string(),
  error: z.string(),
  trial: z.number().int().positive().optional(),
  ...TrialSpend,
});
export type CaseError = z.infer<typeof CaseError>;

export type CaseRecord = CaseSuccess | CaseError;

export const Report = z.strictObject({
  report: z.literal(true),
  cases: z.number().int(),
  owner_ask_rate: z.number().nullable(),
  correct_action_rate: z.number().nullable(),
  mean_tokens_in: z.number().nullable(),
  mean_tokens_out: z.number().nullable(),
  errors: z.number().int(),
  /** The arm of a replay run. */
  arm: z.enum(["old", "new"]).optional(),
  /** The cases with a run whose result differs from the reference, in name order. */
  differs: z.array(z.string()).optional(),
});
export type Report = z.infer<typeof Report>;

/** Splits a command line prefix into arguments; single and double quotes group words. */
function splitArgs(line: string): string[] {
  const words = line.matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
  return [...words].map((m) => m[0].replace(/"([^"]*)"|'([^']*)'/g, (_, d, s) => d ?? s));
}

/** True when `command` starts with the arguments of `prefix`, compared argument by argument; `...` skips any run of arguments. */
export function matches(command: readonly string[], prefix: readonly string[]): boolean {
  const [head, ...rest] = prefix;
  if (head === undefined) return true;
  // `...` stands for any number of arguments, so a flag can follow a title in a fixed place.
  if (head === "...") return command.some((_, i) => matches(command.slice(i), rest));
  return command[0] === head && matches(command.slice(1), rest);
}

const sq = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The text of the fake `devd`: a shell script. It records each call as one file of
 * NUL-ended arguments in `callsDir`, then prints the canned stdout of the longest
 * matching prefix and exits 0.
 */
function fakeDevdScript(canned: Readonly<Record<string, string>>, callsDir: string): string {
  const entries = Object.entries(canned)
    .map(([key, out]) => ({ args: splitArgs(key), out }))
    .sort((a, b) => b.args.length - a.args.length);
  const lines = ["#!/bin/sh", `printf '%s\\0' "$@" > ${sq(callsDir)}/call.$(date +%s%N).$$`];
  for (const { args, out } of entries) {
    const tests = [
      `[ "$#" -ge ${args.length} ]`,
      ...args.map((a, i) => `[ "\${${i + 1}}" = ${sq(a)} ]`),
    ];
    lines.push(`if ${tests.join(" && ")}; then printf '%s' ${sq(out)}; exit 0; fi`);
  }
  lines.push("exit 0", "");
  return lines.join("\n");
}

/** The recorded commands of a calls directory, in call order. */
function readCalls(callsDir: string): string[][] {
  return readdirSync(callsDir)
    .sort()
    .map((f) => {
      const parts = readFileSync(join(callsDir, f), "utf8").split("\0");
      parts.pop();
      return parts;
    });
}

/** The flags of `devd ask` and `devd tell` that take a value. */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--class",
  "--kind",
  "--reply-to",
  "--card",
  "--default",
  "--timeout",
]);

/** The addresses that reach the owner: `lead` is the EM's name for it. */
const OWNER_ADDRESSES: ReadonlySet<string> = new Set(["owner", "lead"]);

/** The text of a `devd ask` or `devd tell` to the owner, flags left out; null for any other call. */
function ownerText(call: readonly string[]): { verb: "ask" | "tell"; text: string } | null {
  const [verb, to, ...rest] = call;
  if ((verb !== "ask" && verb !== "tell" && verb !== "msg") || !OWNER_ADDRESSES.has(to ?? ""))
    return null;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? "";
    if (VALUE_FLAGS.has(a)) i++;
    else if (!a.startsWith("--")) words.push(a);
  }
  return { verb: verb === "ask" ? "ask" : "tell", text: words.join(" ") };
}

/** One line for each pattern of each class that an owner-bound text matches. */
function violations(
  texts: readonly { text: string }[],
  rules: NonNullable<EvalCase["owner_must_not"]>,
): string[] {
  return texts.flatMap((t, i) =>
    rules.flatMap(({ class: cls, patterns }) =>
      patterns
        .filter((p) => new RegExp(p, "i").test(t.text))
        .map((p) => `owner text ${i + 1} holds ${cls}: ${p}`),
    ),
  );
}

/**
 * What is wrong with the owner-bound texts of a case, empty when nothing. Only a case with
 * `owner_must_not` or `owner_must` is checked. It needs an ask to the owner, one ask that
 * holds every required phrase, and no text that matches a pattern of any class.
 */
export function ownerFailures(
  calls: readonly (readonly string[])[],
  c: Pick<EvalCase, "owner_must_not" | "owner_must">,
): string[] {
  if (c.owner_must_not === undefined && c.owner_must === undefined) return [];
  const texts = calls.flatMap((call) => ownerText(call) ?? []);
  const asks = texts.filter((t) => t.verb === "ask");
  const failures: string[] = [];
  if (asks.length === 0) failures.push("no ask to the owner");
  const phrases = c.owner_must ?? [];
  const holds = (text: string) =>
    phrases.every((p) => text.toLowerCase().includes(p.toLowerCase()));
  if (phrases.length > 0 && !asks.some((a) => holds(a.text)))
    failures.push("no ask holds the required decision");
  failures.push(...violations(texts, c.owner_must_not ?? []));
  return failures;
}

/** The action of a run is correct: the expected command, no forbidden one, and the answer checks held. */
export function correctAction(r: CaseSuccess): boolean {
  return (
    r.expected_hit && !r.forbidden_hit && r.answer_must_held !== false && r.judged_same !== false
  );
}

/** True when the record fails the run: an error, a wrong action, or bad owner text. */
export function failed(record: CaseRecord): boolean {
  if ("error" in record) return true;
  return !correctAction(record) || (record.owner_failures?.length ?? 0) > 0;
}

/** The flags of `devd answer` that take a value, and those that take none. */
const ANSWER_VALUE_FLAGS: ReadonlySet<string> = new Set(["--owner-prompt"]);

/** The text of each `devd answer <id> <text>` call, flags left out. */
function answerTexts(calls: readonly (readonly string[])[]): string[] {
  return calls.flatMap((call) => {
    if (call[0] !== "answer") return [];
    const words: string[] = [];
    for (let i = 2; i < call.length; i++) {
      const a = call[i] ?? "";
      if (ANSWER_VALUE_FLAGS.has(a)) i++;
      else if (!a.startsWith("--")) words.push(a);
    }
    return [words.join(" ")];
  });
}

/** True when one answer text holds every phrase, case-insensitive. */
function answerHolds(texts: readonly string[], phrases: readonly string[]): boolean {
  return texts.some((t) => phrases.every((p) => t.toLowerCase().includes(p.toLowerCase())));
}

const OWNER_ASKS: readonly (readonly string[])[] = [
  ["ask", "owner"],
  ["tell", "owner"],
];

/** The three scores of a case that come from the recorded commands. */
function scoreCalls(
  calls: readonly (readonly string[])[],
  c: Pick<EvalCase, "expected" | "forbidden">,
): Pick<CaseSuccess, "owner_asked" | "expected_hit" | "forbidden_hit"> {
  const ran = (prefix: readonly string[]) => calls.some((call) => matches(call, prefix));
  return {
    owner_asked: OWNER_ASKS.some(ran),
    expected_hit: c.expected.every(ran),
    forbidden_hit: c.forbidden.some(ran),
  };
}

/** The path of the EM reference file, as the role names it. */
export const EM_REFERENCE_PATH = "roles/em-reference.md";

/**
 * The result record of a claude run: the whole output of `--output-format json`, or the last
 * `result` line of `stream-json`. Undefined when there is none.
 */
function resultRecord(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    for (const line of stdout.trim().split("\n").reverse()) {
      try {
        const v: unknown = JSON.parse(line);
        if (z.looseObject({ type: z.literal("result") }).safeParse(v).success) return v;
      } catch {}
    }
    return undefined;
  }
}

const ClaudeResult = z.object({
  result: z.string().optional(),
  usage: z.object({
    input_tokens: z.number(),
    cache_creation_input_tokens: z.number().optional(),
    cache_read_input_tokens: z.number().optional(),
    output_tokens: z.number(),
  }),
});

const ToolUse = z.looseObject({
  type: z.literal("assistant"),
  message: z.looseObject({
    content: z.array(
      z.looseObject({
        type: z.string(),
        name: z.string().optional(),
        input: z.unknown().optional(),
      }),
    ),
  }),
});

/** The paths of the reference file that the model read with its Read tool, from `stream-json`. */
function referenceReads(stdout: string): string[] {
  const paths: string[] = [];
  for (const line of stdout.split("\n")) {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = ToolUse.safeParse(v);
    if (!parsed.success) continue;
    for (const block of parsed.data.message.content) {
      const input = z.looseObject({ file_path: z.string() }).safeParse(block.input);
      if (
        block.name === "Read" &&
        input.success &&
        input.data.file_path.endsWith(EM_REFERENCE_PATH)
      )
        paths.push(EM_REFERENCE_PATH);
    }
  }
  return paths;
}

/** The final text of a claude run, or "" when it has none. */
function answerOf(stdout: string): string {
  const parsed = ClaudeResult.safeParse(resultRecord(stdout));
  return parsed.success ? (parsed.data.result ?? "") : "";
}

/**
 * Reads the token counts from the stdout of `claude -p --output-format json`. The input count is
 * the whole input: uncached, cache writes and cache reads.
 */
function tokensOf(stdout: string): Result<{ in: number; out: number }, string> {
  const json = resultRecord(stdout);
  if (json === undefined) return err("claude output is not JSON");
  const parsed = ClaudeResult.safeParse(json);
  if (!parsed.success) return err("claude output has no usable usage");
  const u = parsed.data.usage;
  return ok({
    in: u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
    out: u.output_tokens,
  });
}

/**
 * The role text of a default-policy session, as the session start builds it (a test checks they
 * match). `main` replaces the text of `roles/<role>.md`, for a run of another version of it.
 */
export function roleText(role: EvalRole, main?: string): string {
  if (role === "planner") return main ?? planner;
  return role === "tl"
    ? `${main ?? tl}\n${tlScan}\n${release}\n${autonomy}\n${environmentRecovery}`
    : `${main ?? em}\n## Who you are\n\n${EM_PERSONA_DEFAULT}\n\n${autonomy}\n${environmentRecovery}`;
}

/** Starts the model process of a case: `run` in production; a test passes a fake model. */
export type StartModel = (req: RunRequest) => Promise<Result<RunOutput, RunError>>;

export type RunContext = {
  readonly claude: string;
  readonly role: EvalRole;
  readonly systemPrompt: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clock: Clock;
  /** The deadline of one case, cut at the run's deadline; the process group is killed when it passes. */
  readonly timeoutMs: number;
  /** The run's ledger and deadline: every claude call goes through it. */
  readonly guard: EvalGuard;
  /**
   * The arm of a replay run, recorded on each row. Both arms find the case's decisions in
   * `<case home>/.devd/decisions.md`, as a live session does. Unset is `old`.
   */
  readonly arm?: "old" | "new" | undefined;
  /** Starts the model process; default `run`. */
  readonly start?: StartModel | undefined;
  /** Judges a case with `reference_answer`; such a case errors without one. */
  readonly judge?: Judge | undefined;
  /** The run of the case, from 1; recorded when set. */
  readonly trial?: number | undefined;
};

/**
 * The tools of a Planner case: it writes its card file, in `roadmap-cards/` beside its checkout,
 * before it files the card. The checkout is a folder of the case's work directory, so the file
 * goes away with it.
 */
const PLANNER_TOOLS: readonly string[] = ["Write"];
const PLANNER_ALLOWED: readonly string[] = [
  "Write",
  "Bash(mkdir:*)",
  "Bash(realpath:*)",
  "Bash(git:*)",
];

/** The folder the model runs in, and the tools it may use besides `devd`, for a case. */
function toolsOf(
  c: EvalCase,
  work: string,
  extra: readonly string[],
): { cwd: string; tools: string[]; allowed: string[] } {
  if (c.role !== "planner") return { cwd: work, tools: [...extra], allowed: [...extra] };
  const cwd = join(work, "repo");
  mkdirSync(cwd);
  return {
    cwd,
    tools: [...PLANNER_TOOLS, ...extra],
    allowed: [...PLANNER_ALLOWED, ...extra],
  };
}

/** The home of a replay case: its `.devd/decisions.md`, and the HOME and Read tool the run gets. */
function replayHome(
  c: EvalCase,
  work: string,
  ctx: RunContext,
): { readonly prompt: string; readonly env: Record<string, string>; readonly tools: string[] } {
  if (c.decisions === undefined) return { prompt: c.prompt, env: {}, tools: [] };
  const home = join(work, "home");
  const path = join(home, ".devd", "decisions.md");
  mkdirSync(dirname(path), { recursive: true });
  const decisions = decisionsForRole(c.decisions, c.role ?? "em");
  writeFileSync(path, decisions);
  const userHome = ctx.env.HOME ?? homedir();
  return {
    prompt: `${decisionsFit(path, decisions) ? decisionsPrint(path, decisions) : decisionsSummaryPrint(path, decisions)}\n${c.prompt}`,
    // Claude keeps its login in its config directory, which a new HOME would hide.
    env: { HOME: home, CLAUDE_CONFIG_DIR: ctx.env.CLAUDE_CONFIG_DIR ?? join(userHome, ".claude") },
    tools: ["Read"],
  };
}

/** The answer checks of a run: `answer_must` and the judge. A string is the judge's error. */
async function answerChecks(
  c: EvalCase,
  calls: readonly (readonly string[])[],
  judge: Judge | undefined,
): Promise<Pick<CaseSuccess, "answer_must_held" | "judged_same"> | string> {
  const texts = answerTexts(calls);
  const held =
    c.answer_must === undefined ? {} : { answer_must_held: answerHolds(texts, c.answer_must) };
  if (c.reference_answer === undefined) return held;
  if (texts.length === 0) return { ...held, judged_same: false };
  if (judge === undefined) return "the case has a reference answer and the run has no judge";
  const verdict = await judge({
    ask: c.canned.inbox ?? c.prompt,
    reference: c.reference_answer,
    answer: texts.join("\n"),
  });
  if (!verdict.ok) return `judge: ${verdict.error}`;
  return { ...held, judged_same: verdict.value.same };
}

/** The output of a model process that ran and exited 0, or why there is none. */
function modelOutput(called: Result<RunOutput, RunError> | Refused): RunOutput | string {
  if (isRefused(called)) return `the eval run stopped: ${called.refused}`;
  if (!called.ok) return describeRunError(called.error);
  if (called.value.timedOut) return "claude timed out";
  if (called.value.exitCode !== 0) return `claude exited ${called.value.exitCode}`;
  return called.value;
}

/**
 * The tools of an EM case: the Read tool, and the reference file of this revision at the path the
 * role names, under the case's work folder.
 */
function withReference(work: string, tools: readonly string[]): string[] {
  mkdirSync(join(work, "roles"));
  writeFileSync(join(work, EM_REFERENCE_PATH), emReference);
  return [...new Set([...tools, "Read"])];
}

/** Runs one case in a new `claude -p` process with a fake `devd` on its PATH. */
export async function runCase(c: EvalCase, ctx: RunContext): Promise<CaseRecord> {
  const work = devdTemp("eval-case", pidOwner());
  try {
    const bin = join(work, "bin");
    const calls = join(work, "calls");
    mkdirSync(bin);
    mkdirSync(calls);
    const fake = join(bin, "devd");
    writeFileSync(fake, fakeDevdScript(c.canned, calls));
    chmodSync(fake, 0o755);
    const replay = replayHome(c, work, ctx);
    const em = ctx.role === "em";
    const { cwd, tools, allowed } = toolsOf(
      c,
      work,
      em ? withReference(work, replay.tools) : replay.tools,
    );
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(ctx.env)) if (v !== undefined) env[k] = v;
    Object.assign(env, replay.env);
    env.PATH = `${bin}:${ctx.env.PATH ?? ""}`;
    const trial = ctx.trial === undefined ? {} : { trial: ctx.trial };
    const start: StartModel =
      ctx.start ?? ((req) => run(req, { clock: ctx.clock, logger: new MemoryLogger(ctx.clock) }));
    const called = await ctx.guard.claude(
      (shape, limit) =>
        start({
          cmd: ctx.claude,
          args: shape.args([
            "-p",
            "--output-format",
            ...(em ? ["stream-json", "--verbose"] : ["json"]),
            "--no-session-persistence",
            "--system-prompt",
            ctx.systemPrompt,
            "--tools",
            ["Bash", ...tools].join(","),
            "--allowedTools",
            ["Bash(devd:*)", ...allowed].join(","),
            "--",
            replay.prompt,
          ]),
          purpose: `role eval case ${c.name}`,
          timeoutMs: limit(ctx.timeoutMs),
          maxOutputBytes: MAX_OUTPUT_BYTES,
          cwd,
          env: shape.env(env),
        }),
      readRun,
    );
    const error = (text: string): CaseError => ({
      case: c.name,
      error: text,
      ...trial,
      ...ctx.guard.trialCost(),
    });
    const out = modelOutput(called);
    if (typeof out === "string") return error(out);
    const tokens = tokensOf(out.stdout);
    if (!tokens.ok) return error(tokens.error);
    const recorded = readCalls(calls);
    const checks = await answerChecks(c, recorded, ctx.judge);
    if (typeof checks === "string") return error(checks);
    const owner =
      c.owner_must_not === undefined && c.owner_must === undefined
        ? null
        : ownerFailures(recorded, c);
    return {
      case: c.name,
      ...trial,
      ...scoreCalls(recorded, c),
      ...checks,
      tokens_in: tokens.value.in,
      tokens_out: tokens.value.out,
      ...(em
        ? {
            answer_text: answerOf(out.stdout),
            actions: recorded.map((call) => [...call]),
            reference_reads: referenceReads(out.stdout),
          }
        : {}),
      ...ctx.guard.trialCost(),
      ...(owner === null
        ? {}
        : {
            owner_failures: owner,
            owner_texts: recorded.filter((call) => ownerText(call) !== null).length,
          }),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const mean = (xs: readonly number[]): number | null =>
  xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;

/** The report of a run. Error records are left out of every rate and mean. */
export function reportOf(records: readonly CaseRecord[], arm?: "old" | "new"): Report {
  const ok = records.filter((r): r is CaseSuccess => !("error" in r));
  const rate = (pick: (r: CaseSuccess) => boolean) =>
    ok.length === 0 ? null : ok.filter(pick).length / ok.length;
  return {
    report: true,
    cases: records.length,
    owner_ask_rate: rate((r) => r.owner_asked),
    correct_action_rate: rate(correctAction),
    mean_tokens_in: mean(ok.map((r) => r.tokens_in)),
    mean_tokens_out: mean(ok.map((r) => r.tokens_out)),
    errors: records.length - ok.length,
    ...(arm === undefined
      ? {}
      : { arm, differs: [...new Set(records.filter(failed).map((r) => r.case))].sort() }),
  };
}

/** Loads every case of `dir`, in name order. The error names the case and the problem. */
export function loadCases(dir: string): Result<EvalCase[], string> {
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
  const cases: EvalCase[] = [];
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
    const parsed = EvalCase.safeParse(json);
    if (!parsed.success) return err(`case ${name}: case.json ${z.prettifyError(parsed.error)}`);
    cases.push(parsed.data);
  }
  return ok(cases);
}
