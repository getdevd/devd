import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { BudgetFlag, type EvalGuard, finishGuard, openGuard } from "../eval/guard.ts";
import { runTlCase } from "../eval/tl.ts";
import { TlCase } from "../eval/tl-case.ts";
import { runTlSuite } from "../eval/tl-suite.ts";
import { startEngineerEval } from "../sessions/claude/eval.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

export async function evalTlCommand(
  args: readonly string[],
  deps: CliDeps,
  role: "tl" | "em" = "tl",
): Promise<number> {
  const start = deps.clock.now();
  const parsed = parseCommand(
    args,
    {
      case: { type: "string" },
      out: { type: "string" },
      model: { type: "string" },
      "role-file": { type: "string" },
      "budget-usd": { type: "string" },
    },
    z.strictObject({
      case: z.string(),
      out: z.string(),
      model: z.string(),
      "role-file": z.string().optional(),
      "budget-usd": BudgetFlag,
    }),
    z.tuple([]),
  );
  if (!parsed.ok) {
    deps.err(
      `usage: devd eval ${role} --case <json> --out <new-dir> --model <model> [--budget-usd <n>] [--role-file <complete-role.md>]\n`,
    );
    return EXIT_USAGE;
  }
  const f = parsed.value.flags;
  const c = TlCase.parse(JSON.parse(readFileSync(f.case, "utf8")));
  if (c.role !== role) throw new Error(`expected ${role} case`);
  const guard = await guardOf(deps, start, f.model, f["budget-usd"], `eval ${role}`);
  if (guard === null) return EXIT_USAGE;
  const [result] = await guard.each(
    [c],
    (x) => x.name,
    (x) =>
      runTlCase(x, {
        startAgent: deps.evalAgent ?? startEngineerEval,
        model: f.model,
        out: f.out,
        toolCommand: process.execPath,
        toolArgs: process.argv[1]?.endsWith(".ts") === true ? [resolve(process.argv[1])] : [],
        clock: deps.clock,
        env: deps.env,
        guard,
        promptOverride:
          f["role-file"] === undefined ? undefined : readFileSync(f["role-file"], "utf8"),
      }),
  );
  if (result !== undefined) deps.out(`${JSON.stringify(result)}\n`);
  return finishGuard(guard, deps.out, deps.err, result?.outcome === "passed") ? EXIT_OK : EXIT_FAIL;
}

/** The guard of a claude-only run, or null after the reason is printed. */
export async function guardOf(
  deps: CliDeps,
  start: number,
  model: string,
  budget: number | undefined,
  name: string,
): Promise<EvalGuard | null> {
  const opened = await openGuard({
    env: deps.env,
    clock: deps.clock,
    start,
    budget,
    claudeModel: model,
    codex: false,
  });
  if (opened.ok) return opened.value;
  deps.err(`devd ${name}: ${opened.error}\n`);
  return null;
}

const SuiteFlags = z.strictObject({
  cases: z.string(),
  out: z.string(),
  model: z.string(),
  trials: z.enum(["1", "3"]).default("1"),
  "baseline-role": z.string().optional(),
  "candidate-role": z.string().optional(),
  "budget-usd": BudgetFlag,
});

export async function evalTlSuiteCommand(
  args: readonly string[],
  deps: CliDeps,
  role: "tl" | "em" = "tl",
): Promise<number> {
  const start = deps.clock.now();
  const parsed = parseCommand(
    args,
    {
      cases: { type: "string" },
      out: { type: "string" },
      model: { type: "string" },
      trials: { type: "string" },
      "baseline-role": { type: "string" },
      "candidate-role": { type: "string" },
      "budget-usd": { type: "string" },
    },
    SuiteFlags,
    z.tuple([]),
  );
  if (!parsed.ok) {
    deps.err(
      `usage: devd eval ${role}-suite --cases <dir> --out <new-dir> --model <model> [--budget-usd <n>] [--trials 1|3] [--baseline-role <file>] [--candidate-role <file>]\n`,
    );
    return EXIT_USAGE;
  }
  const f = parsed.value.flags;
  const guard = await guardOf(deps, start, f.model, f["budget-usd"], `eval ${role}-suite`);
  if (guard === null) return EXIT_USAGE;
  const source = process.argv[1]?.endsWith(".ts") === true;
  const report = await runTlSuite({
    startAgent: deps.evalAgent ?? startEngineerEval,
    guard,
    model: f.model,
    out: f.out,
    toolCommand: process.execPath,
    toolArgs: source ? [resolve(process.argv[1] ?? "src/cli/main.ts")] : [],
    clock: deps.clock,
    env: deps.env,
    cases: f.cases,
    role,
    trials: f.trials === "3" ? 3 : 1,
    baselineRole: f["baseline-role"],
    candidateRole: f["candidate-role"],
  });
  deps.out(`${JSON.stringify(report)}\n`);
  const passed = report.complete && report.trials.every((r) => r.result.outcome === "passed");
  return finishGuard(guard, deps.out, deps.err, passed) ? EXIT_OK : EXIT_FAIL;
}
