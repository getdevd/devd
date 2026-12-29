import { resolve } from "node:path";
import { z } from "zod";
import { readEngineerCase, runEngineerCase } from "../eval/engineer.ts";
import { EngineerCase } from "../eval/engineer-case.ts";
import { runEngineerSuite } from "../eval/engineer-suite.ts";
import { BudgetFlag, finishGuard } from "../eval/guard.ts";
import { startEngineerEval } from "../sessions/claude/eval.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { guardOf } from "./eval-tl.ts";

const Flags = z.strictObject({
  case: z.string(),
  out: z.string(),
  model: z.string(),
  image: z.string(),
  "budget-usd": BudgetFlag,
});
/** Explicit opt-in model run. No HQ, tracker, provider API key or production tools are used. */
export async function evalEngineerCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const start = deps.clock.now();
  const parsed = parseCommand(
    args,
    {
      case: { type: "string" },
      out: { type: "string" },
      model: { type: "string" },
      image: { type: "string" },
      "budget-usd": { type: "string" },
    },
    Flags,
    z.tuple([]),
  );
  if (!parsed.ok) {
    deps.err(
      "usage: devd eval engineer --case <json> --out <new-dir> --model <model> --image <image> [--budget-usd <n>]\n",
    );
    return EXIT_USAGE;
  }
  const flags = parsed.value.flags;
  const c = EngineerCase.parse(readEngineerCase(flags.case));
  const guard = await guardOf(deps, start, flags.model, flags["budget-usd"], "eval engineer");
  if (guard === null) return EXIT_USAGE;
  const source = process.argv[1]?.endsWith(".ts") === true;
  const [result] = await guard.each(
    [c],
    (x) => x.name,
    (x) =>
      runEngineerCase(x, {
        startAgent: deps.evalAgent ?? startEngineerEval,
        model: flags.model,
        image: flags.image,
        out: flags.out,
        toolCommand: process.execPath,
        toolArgs: source ? [resolve(process.argv[1] ?? "src/cli/main.ts")] : [],
        clock: deps.clock,
        env: deps.env,
        guard,
        exec: deps.evalDocker,
      }),
  );
  if (result !== undefined) deps.out(`${JSON.stringify(result)}\n`);
  return finishGuard(guard, deps.out, deps.err, result?.outcome === "passed") ? EXIT_OK : EXIT_FAIL;
}

const SuiteFlags = z.strictObject({
  cases: z.string(),
  out: z.string(),
  model: z.string(),
  image: z.string(),
  trials: z.enum(["1", "3"]).default("1"),
  "baseline-role": z.string().optional(),
  "candidate-role": z.string().optional(),
  "budget-usd": BudgetFlag,
});

export async function evalEngineerSuiteCommand(
  args: readonly string[],
  deps: CliDeps,
): Promise<number> {
  const start = deps.clock.now();
  const parsed = parseCommand(
    args,
    {
      cases: { type: "string" },
      out: { type: "string" },
      model: { type: "string" },
      image: { type: "string" },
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
      "usage: devd eval engineer-suite --cases <dir> --out <new-dir> --model <model> --image <image> [--budget-usd <n>] [--trials 1|3] [--baseline-role <file>] [--candidate-role <file>]\n",
    );
    return EXIT_USAGE;
  }
  const f = parsed.value.flags;
  const guard = await guardOf(deps, start, f.model, f["budget-usd"], "eval engineer-suite");
  if (guard === null) return EXIT_USAGE;
  const source = process.argv[1]?.endsWith(".ts") === true;
  const report = await runEngineerSuite({
    startAgent: deps.evalAgent ?? startEngineerEval,
    guard,
    exec: deps.evalDocker,
    model: f.model,
    image: f.image,
    out: f.out,
    toolCommand: process.execPath,
    toolArgs: source ? [resolve(process.argv[1] ?? "src/cli/main.ts")] : [],
    clock: deps.clock,
    env: deps.env,
    cases: f.cases,
    trials: f.trials === "3" ? 3 : 1,
    baselineRole: f["baseline-role"],
    candidateRole: f["candidate-role"],
  });
  deps.out(`${JSON.stringify(report)}\n`);
  const passed = report.complete && report.trials.every((r) => r.result.outcome === "passed");
  return finishGuard(guard, deps.out, deps.err, passed) ? EXIT_OK : EXIT_FAIL;
}
