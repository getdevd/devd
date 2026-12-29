import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig, ReviewTool } from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { BudgetFlag, type EvalGuard, finishGuard, openGuard } from "../eval/guard.ts";
import { caseText, loadReviewCases, type ReviewRecord, reviewRecords } from "../eval/review.ts";
import { extractReview } from "../eval/review-extract.ts";
import { reviewGate } from "../eval/review-gate.ts";
import { buildPartial, gradeCases } from "../eval/review-partial.ts";
import { plantCase } from "../eval/review-plant.ts";
import { gitIn } from "../eval/review-repo.ts";
import { MAX_PROMPT_CHARS, runArm, TRIAL_LIMIT_MS } from "../eval/review-run.ts";
import { reviewTrend } from "../eval/review-trend.ts";
import { arbiterFor } from "../gates/review/arbiter.ts";
import { fallbackReviewer } from "../gates/review/fallback.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { evalSpecReviewCommand } from "./eval-spec-review.ts";
import { reviewModelOf, reviewSettingsOf } from "./ledger-of.ts";

/** The devd log: config's `log_path`, else `devd.log` in the devd home. */
function logOf(deps: CliDeps): JsonlFileLogger {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  const path = config.ok ? config.value.log_path : undefined;
  return new JsonlFileLogger(path ?? join(home, "devd.log"), deps.clock);
}

/** Trials of each case per arm, by default. */
const REVIEW_TRIALS = 3;
/** Planted cases review-plant writes, at most, by default. */
const PLANT_COUNT = 6;

const count = z.coerce.number().int().min(1);

const RUN_USAGE =
  "usage: devd eval review --cases <dir> --arm old|new --out <jsonl> [--repeat <n>] [--budget-usd <n>] [--trial-limit <seconds>] [--model <model>] [--tool claude|codex] [--max-prompt-chars <n>]\n";

const RunFlags = z.strictObject({
  cases: z.string().min(1),
  arm: z.enum(["old", "new"]),
  out: z.string().min(1),
  repeat: count.optional(),
  "budget-usd": BudgetFlag,
  "trial-limit": count.optional(),
  model: z.string().min(1).optional(),
  tool: ReviewTool.optional(),
  "max-prompt-chars": count.optional(),
});

/** The prompt and time limits of each trial: the flags, or the defaults. */
const limitsOf = (f: {
  readonly "max-prompt-chars"?: number | undefined;
  readonly "trial-limit"?: number | undefined;
}) => ({
  maxPromptChars: f["max-prompt-chars"] ?? MAX_PROMPT_CHARS,
  trialLimitMs: f["trial-limit"] === undefined ? TRIAL_LIMIT_MS : f["trial-limit"] * 1000,
});

/**
 * The guard of a review run, or null after the reason is printed. The review and its arbiter use
 * the two tools: `claudeModel` for the claude one, and codex.
 */
async function reviewGuard(
  deps: CliDeps,
  start: number,
  budget: number | undefined,
  claudeModel: string,
): Promise<EvalGuard | null> {
  const opened = await openGuard({
    env: deps.env,
    clock: deps.clock,
    start,
    budget,
    claudeModel,
    codex: true,
    exec: deps.evalCodex,
  });
  if (opened.ok) return opened.value;
  deps.err(`devd eval review: ${opened.error}\n`);
  return null;
}

/**
 * `devd eval review`: runs the real review of each case `--repeat` times (default 3) on a
 * scratch repository and store, one trial at a time within the run's budget and deadline, each
 * within `--trial-limit` seconds (default 200), and writes one JSON line per trial to `--out`. A
 * run again on the same `--out` keeps its finished trials and runs the missing or failed ones.
 * It never opens the devd store.
 */
async function evalReviewCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const start = deps.clock.now();
  const flags = parseFlags(
    args,
    {
      cases: { type: "string" },
      arm: { type: "string" },
      out: { type: "string" },
      repeat: { type: "string" },
      "budget-usd": { type: "string" },
      "trial-limit": { type: "string" },
      model: { type: "string" },
      tool: { type: "string" },
      "max-prompt-chars": { type: "string" },
    },
    RunFlags,
  );
  if (!flags.ok) {
    deps.err(`devd eval review: ${flags.error}\n${RUN_USAGE}`);
    return EXIT_USAGE;
  }
  const f = flags.value;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`devd eval review: ${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const settings = await reviewSettingsOf(deps, config.value);
  if (!settings.ok) {
    deps.err(`devd eval review: cannot read review settings: ${settings.error}\n`);
    return EXIT_FAIL;
  }
  const set = loadReviewCases(f.cases);
  if (!set.ok) {
    deps.err(`devd eval review: ${set.error}\n`);
    return EXIT_FAIL;
  }
  const tool = f.tool ?? settings.value.tool;
  const model =
    f.model ?? reviewModelOf(tool === settings.value.tool ? settings.value : { model: null });
  const logger = new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock);
  const arbiter = arbiterFor(deps.reviewer, tool, { clock: deps.clock, logger });
  const guard = await reviewGuard(
    deps,
    start,
    f["budget-usd"],
    tool === "claude" ? model : arbiter.model,
  );
  if (guard === null) return EXIT_USAGE;
  const ran = await runArm(
    set.value.cases,
    f.repeat ?? REVIEW_TRIALS,
    f.out,
    {
      set: set.value.set,
      arm: f.arm,
      tool,
      reviewer: fallbackReviewer("code", [{ tool, model }], deps.reviewer, {
        clock: deps.clock,
        logger,
      }),
      arbiter,
      ...limitsOf(f),
      guard,
      clock: deps.clock,
      logger,
    },
    (r) => deps.out(`${JSON.stringify(r)}\n`),
  );
  if (!ran.ok) {
    deps.err(`devd eval review: ${ran.error}\n`);
    return EXIT_FAIL;
  }
  const errors = ran.value.filter((r) => r.outcome === "error").length;
  if (errors > 0)
    deps.err(
      `devd eval review: ${errors} trials failed; run the same command again to retry them\n`,
    );
  return finishGuard(guard, deps.out, deps.err, errors === 0) ? EXIT_OK : EXIT_FAIL;
}

const GATE_USAGE =
  "usage: devd eval review-gate --cases <dir> --old <jsonl> --new <jsonl> [--trials <n>] [--out <report.json>]\n";

const GateFlags = z.strictObject({
  cases: z.string().min(1),
  old: z.string().min(1),
  new: z.string().min(1),
  trials: count.optional(),
  out: z.string().min(1).optional(),
});

/** The records of an arm's output file, or the error. */
function readArm(path: string): ReviewRecord[] | { readonly error: string } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return { error: `cannot read ${path}: ${e instanceof Error ? e.message : String(e)}` };
  }
  const records = reviewRecords(text);
  return records.ok ? records.value : { error: `${path}: ${records.error}` };
}

/**
 * `devd eval review-gate`: compares the two arms of `devd eval review` over the set in
 * `--cases`, prints the report and writes it to `--out`. Exits 1 when the gate fails.
 */
function evalReviewGateCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(
    args,
    {
      cases: { type: "string" },
      old: { type: "string" },
      new: { type: "string" },
      trials: { type: "string" },
      out: { type: "string" },
    },
    GateFlags,
  );
  if (!flags.ok) {
    deps.err(`devd eval review-gate: ${flags.error}\n${GATE_USAGE}`);
    return EXIT_USAGE;
  }
  const set = loadReviewCases(flags.value.cases);
  if (!set.ok) {
    deps.err(`devd eval review-gate: ${set.error}\n`);
    return EXIT_FAIL;
  }
  const oldArm = readArm(flags.value.old);
  const newArm = readArm(flags.value.new);
  for (const a of [oldArm, newArm])
    if ("error" in a) deps.err(`devd eval review-gate: ${a.error}\n`);
  if ("error" in oldArm || "error" in newArm) return EXIT_FAIL;
  const report = reviewGate(oldArm, newArm, {
    cases: set.value.cases,
    set: set.value.set,
    trials: flags.value.trials ?? REVIEW_TRIALS,
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (flags.value.out !== undefined) writeFileSync(flags.value.out, text);
  deps.out(text);
  return report.passed ? EXIT_OK : EXIT_FAIL;
}

const EXTRACT_USAGE =
  "usage: devd eval review-extract --repo <clone> --out <dir> [--db <path>] [--clean <n>] [--fix-rounds <n>] [--seed <n>] [--max-tokens <n>]\n";

const ExtractFlags = z.strictObject({
  repo: z.string().min(1),
  out: z.string().min(1),
  db: z.string().min(1).optional(),
  clean: count.optional(),
  "fix-rounds": count.optional(),
  seed: z.coerce.number().int().min(0).optional(),
  "max-tokens": count.optional(),
});

/** The `set` line of a case directory: the id every record and the gate report carry. */
function setLine(dir: string): string {
  const set = loadReviewCases(dir);
  return set.ok ? `set ${set.value.set} (${set.value.cases.length} cases)\n` : "";
}

/** True when `dir` exists and holds a file. */
const notEmpty = (dir: string): boolean => existsSync(dir) && readdirSync(dir).length > 0;

/**
 * `devd eval review-extract`: writes clean and fix-round review cases of landed cards of the
 * repo of `--repo` (default: 8 clean, 6 fix-round, seed 1). It opens the store read-only and
 * writes only under `--out`.
 */
async function evalReviewExtractCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    {
      repo: { type: "string" },
      out: { type: "string" },
      db: { type: "string" },
      clean: { type: "string" },
      "fix-rounds": { type: "string" },
      seed: { type: "string" },
      "max-tokens": { type: "string" },
    },
    ExtractFlags,
  );
  if (!flags.ok) {
    deps.err(`devd eval review-extract: ${flags.error}\n${EXTRACT_USAGE}`);
    return EXIT_USAGE;
  }
  const f = flags.value;
  if (notEmpty(f.out)) {
    deps.err(`devd eval review-extract: ${f.out} is not empty; extract into a new directory\n`);
    return EXIT_USAGE;
  }
  const extracted = await extractReview({
    db: f.db ?? join(devdHome(deps.env), "devd.db"),
    repo: isAbsolute(f.repo) ? f.repo : resolve(deps.cwd, f.repo),
    clean: f.clean ?? 8,
    fixRounds: f["fix-rounds"] ?? 6,
    seed: f.seed ?? 1,
    maxTokens: f["max-tokens"] ?? 100_000,
    deps: { clock: deps.clock, logger: logOf(deps) },
  });
  if (!extracted.ok) {
    deps.err(`devd eval review-extract: ${extracted.error}\n`);
    return EXIT_FAIL;
  }
  const { cases, skipped, reasons } = extracted.value;
  for (const line of skipped) deps.err(`skipped ${line}\n`);
  for (const c of cases) {
    mkdirSync(join(f.out, c.name), { recursive: true });
    writeFileSync(join(f.out, c.name, "case.json"), caseText(c));
  }
  const clean = cases.filter((c) => c.kind === "clean").length;
  deps.out(
    `wrote ${clean} clean and ${cases.length - clean} fix-round cases to ${f.out}\n${JSON.stringify({ skipped: reasons })}\n${setLine(f.out)}`,
  );
  return EXIT_OK;
}

const PLANT_USAGE =
  "usage: devd eval review-plant --cases <dir> --out <dir> --test-cmd '<command with {tests}>' [--seed <n>] [--count <n>]\n";

const PlantFlags = z.strictObject({
  cases: z.string().min(1),
  out: z.string().min(1),
  "test-cmd": z.string().min(1),
  seed: z.coerce.number().int().min(0).optional(),
  count: count.optional(),
});

/**
 * `devd eval review-plant`: for each clean case of `--cases`, in name order, plants one defect
 * the change's own tests catch and writes the planted case to `--out` (it may be the same
 * directory); it stops after `--count` planted cases (default 6). It prints each planted
 * defect as a one-line diff and why each other case has none.
 */
async function evalReviewPlantCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    {
      cases: { type: "string" },
      out: { type: "string" },
      "test-cmd": { type: "string" },
      seed: { type: "string" },
      count: { type: "string" },
    },
    PlantFlags,
  );
  if (!flags.ok) {
    deps.err(`devd eval review-plant: ${flags.error}\n${PLANT_USAGE}`);
    return EXIT_USAGE;
  }
  const f = flags.value;
  const set = loadReviewCases(f.cases);
  if (!set.ok) {
    deps.err(`devd eval review-plant: ${set.error}\n`);
    return EXIT_FAIL;
  }
  const logger = logOf(deps);
  let planted = 0;
  const most = f.count ?? PLANT_COUNT;
  for (const c of set.value.cases.filter((x) => x.kind === "clean")) {
    if (planted >= most) break;
    const res = await plantCase(c, f["test-cmd"], f.seed ?? 1, { clock: deps.clock, logger });
    if (res.kind === "left-out") {
      deps.err(`left out ${res.line}\n`);
      continue;
    }
    const dir = join(f.out, res.planted.name);
    if (existsSync(dir)) {
      deps.err(`left out ${c.name}: ${dir} exists\n`);
      continue;
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "case.json"), caseText(res.planted));
    deps.out(`${res.line}\n`);
    planted++;
  }
  deps.out(`planted ${planted} cases in ${f.out}\n${setLine(f.out)}`);
  return EXIT_OK;
}

const PARTIAL_USAGE =
  "usage: devd eval review-partial --cases <dir> --out <dir> [--count <n>]\n       devd eval review-partial --cases <dir> --grade <records.jsonl>\n";

const PartialFlags = z.strictObject({
  cases: z.string().min(1),
  out: z.string().min(1).optional(),
  grade: z.string().min(1).optional(),
  count: count.optional(),
});

/** The partial and control cases the set holds, each. */
const PARTIAL_COUNT = 3;

/**
 * `devd eval review-partial --grade`: one `PASS|FAIL <case>` line per case of the set, from the
 * records of `devd eval review`. Exits 0 only when every case passes. It calls no model.
 */
function gradePartial(cases: string, recordsPath: string, deps: CliDeps): number {
  const set = loadReviewCases(cases);
  if (!set.ok) {
    deps.err(`devd eval review-partial: ${set.error}\n`);
    return EXIT_FAIL;
  }
  const records = readArm(recordsPath);
  if ("error" in records) {
    deps.err(`devd eval review-partial: ${records.error}\n`);
    return EXIT_FAIL;
  }
  const grades = gradeCases(records, set.value.cases);
  for (const g of grades)
    deps.out(`${g.passed ? "PASS" : "FAIL"} ${g.name}${g.passed ? "" : ` (${g.reason})`}\n`);
  return grades.length > 0 && grades.every((g) => g.passed) ? EXIT_OK : EXIT_FAIL;
}

/**
 * `devd eval review-partial`: from the clean and planted cases of `--cases`, writes to `--out`
 * the partial cases (`<name>-partial`: a clean case whose card has one more untagged criterion,
 * taken from another case whose files the change does not touch) and the control cases
 * (`<name>-control`: a planted case with the same added criterion). A pair that shares a path is
 * refused. Fails when fewer than 3 of either could be built. With `--grade` it grades records.
 */
async function evalReviewPartialCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    {
      cases: { type: "string" },
      out: { type: "string" },
      grade: { type: "string" },
      count: { type: "string" },
    },
    PartialFlags,
  );
  if (!flags.ok) {
    deps.err(`devd eval review-partial: ${flags.error}\n${PARTIAL_USAGE}`);
    return EXIT_USAGE;
  }
  const f = flags.value;
  if ((f.out === undefined) === (f.grade === undefined)) {
    deps.err(`devd eval review-partial: give --out or --grade\n${PARTIAL_USAGE}`);
    return EXIT_USAGE;
  }
  if (f.grade !== undefined) return gradePartial(f.cases, f.grade, deps);
  const outDir = f.out ?? "";
  const set = loadReviewCases(f.cases);
  if (!set.ok) {
    deps.err(`devd eval review-partial: ${set.error}\n`);
    return EXIT_FAIL;
  }
  const logger = logOf(deps);
  const changedOf = new Map<string, string[]>();
  for (const c of set.value.cases.filter((x) => x.kind === "clean")) {
    const names = await gitIn(c.repo, ["diff", "--name-only", c.base_commit, c.head_tree], {
      clock: deps.clock,
      logger,
    });
    if (!names.ok) {
      deps.err(`devd eval review-partial: ${c.name}: ${names.error}\n`);
      return EXIT_FAIL;
    }
    changedOf.set(
      c.name,
      names.value.split("\n").filter((l) => l !== ""),
    );
  }
  const most = f.count ?? PARTIAL_COUNT;
  const built = buildPartial(set.value.cases, changedOf, most);
  for (const line of built.left) deps.err(`left out ${line}\n`);
  for (const c of [...built.partial, ...built.control]) {
    const dir = join(outDir, c.name);
    if (existsSync(join(dir, "case.json"))) {
      deps.err(`devd eval review-partial: ${dir} exists\n`);
      return EXIT_FAIL;
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "case.json"), caseText(c));
  }
  deps.out(
    `wrote ${built.partial.length} partial and ${built.control.length} control cases to ${outDir}\n${setLine(outDir)}`,
  );
  return built.partial.length >= most && built.control.length >= most ? EXIT_OK : EXIT_FAIL;
}

const TREND_USAGE = "usage: devd eval review-trend [--db <path>] [--days <n>]\n";

const TrendFlags = z.strictObject({
  db: z.string().min(1).optional(),
  days: count.optional(),
});

/** `devd eval review-trend`: one JSON line per UTC day of review numbers. Read-only. */
function evalReviewTrendCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(args, { db: { type: "string" }, days: { type: "string" } }, TrendFlags);
  if (!flags.ok) {
    deps.err(`devd eval review-trend: ${flags.error}\n${TREND_USAGE}`);
    return EXIT_USAGE;
  }
  const trend = reviewTrend(
    flags.value.db ?? join(devdHome(deps.env), "devd.db"),
    deps.clock.now(),
    flags.value.days ?? 14,
  );
  if (!trend.ok) {
    deps.err(`devd eval review-trend: ${trend.error}\n`);
    return EXIT_FAIL;
  }
  for (const day of trend.value) deps.out(`${JSON.stringify(day)}\n`);
  return EXIT_OK;
}

/** One `devd eval` command: its exit code, at once or later. */
type EvalCommand = (args: readonly string[], deps: CliDeps) => number | Promise<number>;

/** The review eval commands of `devd eval`, by name. */
export const REVIEW_EVALS: ReadonlyMap<string, EvalCommand> = new Map<string, EvalCommand>([
  ["review", evalReviewCommand],
  ["review-gate", evalReviewGateCommand],
  ["review-extract", evalReviewExtractCommand],
  ["review-plant", evalReviewPlantCommand],
  ["review-partial", evalReviewPartialCommand],
  ["review-trend", evalReviewTrendCommand],
  ["spec-review", evalSpecReviewCommand],
]);
