import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { devdHome } from "../core/config.ts";
import { BudgetFlag, finishGuard, openGuard } from "../eval/guard.ts";
import { armRecords, extractReplay, GATE_TRIALS, replayGate } from "../eval/replay.ts";
import {
  codexJudge,
  JUDGE_MODEL,
  JudgeControlInput,
  runJudgeControls,
} from "../eval/replay-judge.ts";
import { type CaseRecord, loadCases } from "../eval/role.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const EXTRACT_USAGE =
  "usage: devd eval replay-extract --out <dir> [--db <path>] [--decisions <path>] [--since <epoch ms>] [--count <n>] [--seed <n>]\n";

const ExtractFlags = z.strictObject({
  out: z.string().min(1),
  db: z.string().min(1).optional(),
  decisions: z.string().min(1).optional(),
  since: z.string().regex(/^\d+$/, "must be an epoch in milliseconds").optional(),
  count: z.coerce.number().int().min(1).optional(),
  seed: z.coerce.number().int().min(0).optional(),
});

const readText = (path: string): string | { readonly error: string } => {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    return { error: `cannot read ${path}: ${e instanceof Error ? e.message : String(e)}` };
  }
};

/**
 * `devd eval replay-extract`: writes one replay case per sampled TL ask to the EM of the last 7
 * days that the EM answered or sent on to the owner. It opens the store read-only and reads the
 * decisions file; it writes only under `--out`. Default: 50 cases, seed 1.
 */
export function evalReplayExtractCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(
    args,
    {
      out: { type: "string" },
      db: { type: "string" },
      decisions: { type: "string" },
      since: { type: "string" },
      count: { type: "string" },
      seed: { type: "string" },
    },
    ExtractFlags,
  );
  if (!flags.ok) {
    deps.err(`devd eval replay-extract: ${flags.error}\n${EXTRACT_USAGE}`);
    return EXIT_USAGE;
  }
  const f = flags.value;
  if (existsSync(f.out) && readdirSync(f.out).length > 0) {
    deps.err(
      `devd eval replay-extract: ${f.out} is not empty; extract into a new directory so no old case is kept\n`,
    );
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const decisions = readText(f.decisions ?? join(home, "decisions.md"));
  if (typeof decisions !== "string") {
    deps.err(`devd eval replay-extract: ${decisions.error}\n`);
    return EXIT_FAIL;
  }
  const extracted = extractReplay({
    db: f.db ?? join(home, "devd.db"),
    decisions,
    since: f.since === undefined ? deps.clock.now() - WEEK_MS : Number(f.since),
    count: f.count ?? 50,
    seed: f.seed ?? 1,
  });
  if (!extracted.ok) {
    deps.err(`devd eval replay-extract: ${extracted.error}\n`);
    return EXIT_FAIL;
  }
  for (const line of extracted.value.skipped) deps.err(`skipped ${line}\n`);
  for (const c of extracted.value.cases) {
    mkdirSync(join(f.out, c.name), { recursive: true });
    writeFileSync(join(f.out, c.name, "case.json"), `${JSON.stringify(c, null, 2)}\n`);
  }
  deps.out(`wrote ${extracted.value.cases.length} cases to ${f.out}\n`);
  return EXIT_OK;
}

const GATE_USAGE =
  "usage: devd eval replay-gate --cases <dir> --old <jsonl> --new <jsonl> [--trials <n>] [--out <report.json>]\n";

const GateFlags = z.strictObject({
  cases: z.string().min(1),
  trials: z.coerce.number().int().min(1).optional(),
  old: z.string().min(1),
  new: z.string().min(1),
  out: z.string().min(1).optional(),
});

/** The trial records of an arm's output file, or the error. */
function readArm(path: string): CaseRecord[] | { readonly error: string } {
  const text = readText(path);
  if (typeof text !== "string") return text;
  const records = armRecords(text);
  return records.ok ? records.value : { error: `${path}: ${records.error}` };
}

/**
 * `devd eval replay-gate`: compares the output of `devd eval role --arm old` and `--arm new`
 * over the replay set in `--cases`, each case run `--trials` times (default 3), prints the gate
 * report and writes it to `--out`. Exits 1 when the gate fails.
 */
export function evalReplayGateCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(
    args,
    {
      cases: { type: "string" },
      trials: { type: "string" },
      old: { type: "string" },
      new: { type: "string" },
      out: { type: "string" },
    },
    GateFlags,
  );
  if (!flags.ok) {
    deps.err(`devd eval replay-gate: ${flags.error}\n${GATE_USAGE}`);
    return EXIT_USAGE;
  }
  const set = loadCases(flags.value.cases);
  if (!set.ok) {
    deps.err(`devd eval replay-gate: ${set.error}\n`);
    return EXIT_FAIL;
  }
  const oldArm = readArm(flags.value.old);
  const newArm = readArm(flags.value.new);
  for (const a of [oldArm, newArm])
    if ("error" in a) deps.err(`devd eval replay-gate: ${a.error}\n`);
  if ("error" in oldArm || "error" in newArm) return EXIT_FAIL;
  const report = replayGate(oldArm, newArm, {
    cases: set.value.map((c) => c.name),
    trials: flags.value.trials ?? GATE_TRIALS,
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (flags.value.out !== undefined) writeFileSync(flags.value.out, text);
  deps.out(text);
  return report.passed ? EXIT_OK : EXIT_FAIL;
}

const JUDGE_USAGE =
  "usage: devd eval replay-judge --cases <dir> --controls <json> --out <json> [--model <name>] [--budget-usd <n>]\n";

const JudgeFlags = z.strictObject({
  cases: z.string().min(1),
  controls: z.string().min(1),
  out: z.string().min(1),
  model: z.string().min(1).optional(),
  "budget-usd": BudgetFlag,
});

/** The controls of a file: a JSON array of controls, or an object with a `controls` array. */
function readControls(path: string): JudgeControlInput[] | { readonly error: string } {
  const text = readText(path);
  if (typeof text !== "string") return text;
  try {
    const json: unknown = JSON.parse(text);
    const list = z
      .union([
        z.array(z.looseObject({})),
        z.looseObject({ controls: z.array(z.looseObject({})) }).transform((o) => o.controls),
      ])
      .parse(json);
    return z.array(JudgeControlInput).parse(
      list.map(({ case: c, same_answer, opposite_answer }) => ({
        case: c,
        same_answer,
        opposite_answer,
      })),
    );
  } catch (e) {
    const why =
      e instanceof z.ZodError ? z.prettifyError(e) : e instanceof Error ? e.message : String(e);
    return { error: `${path}: ${why}` };
  }
}

/**
 * `devd eval replay-judge`: runs the real judge on the operator's judge controls (a case of the
 * set, an answer with the reference's disposition and one with the opposite, citing the same
 * decision ids), writes the verdicts with the prompt hash and the model to `--out`, and exits 1
 * when the judge got a control wrong.
 */
export async function evalReplayJudgeCommand(
  args: readonly string[],
  deps: CliDeps,
): Promise<number> {
  const start = deps.clock.now();
  const flags = parseFlags(
    args,
    {
      cases: { type: "string" },
      controls: { type: "string" },
      out: { type: "string" },
      model: { type: "string" },
      "budget-usd": { type: "string" },
    },
    JudgeFlags,
  );
  if (!flags.ok) {
    deps.err(`devd eval replay-judge: ${flags.error}\n${JUDGE_USAGE}`);
    return EXIT_USAGE;
  }
  const f = flags.value;
  const cases = loadCases(f.cases);
  const controls = readControls(f.controls);
  if (!cases.ok) {
    deps.err(`devd eval replay-judge: ${cases.error}\n`);
    return EXIT_FAIL;
  }
  if ("error" in controls) {
    deps.err(`devd eval replay-judge: ${controls.error}\n`);
    return EXIT_FAIL;
  }
  const model = f.model ?? JUDGE_MODEL;
  const opened = await openGuard({
    env: deps.env,
    clock: deps.clock,
    start,
    budget: f["budget-usd"],
    codex: true,
    exec: deps.evalCodex,
  });
  if (!opened.ok) {
    deps.err(`devd eval replay-judge: ${opened.error}\n`);
    return EXIT_USAGE;
  }
  const guard = opened.value;
  const judge = codexJudge({
    clock: deps.clock,
    env: deps.env,
    guard,
    model,
    exec: deps.evalCodex,
  });
  const ran = await runJudgeControls(cases.value, controls, judge, model, guard);
  if (!ran.ok) {
    deps.err(`devd eval replay-judge: ${ran.error}\n`);
    finishGuard(guard, deps.out, deps.err, false);
    return EXIT_FAIL;
  }
  writeFileSync(f.out, `${JSON.stringify(ran.value.file, null, 2)}\n`);
  for (const line of ran.value.wrong) deps.err(`${line}\n`);
  const judged = ran.value.file.controls.length * 2;
  deps.out(`${judged - ran.value.wrong.length} of ${judged} verdicts right; wrote ${f.out}\n`);
  const passed = ran.value.wrong.length === 0;
  return finishGuard(guard, deps.out, deps.err, passed) ? EXIT_OK : EXIT_FAIL;
}
