import { z } from "zod";
import { BudgetFlag, finishGuard } from "../eval/guard.ts";
import {
  loadVerifierCases,
  perCase,
  runVerifierTrial,
  type VerifierTrial,
} from "../eval/verifier.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { guardOf } from "./eval-tl.ts";

const USAGE =
  "usage: devd eval verifier --cases <dir> --model <id> [--trials 1|2|3] [--budget-usd <n>]\n";

const Flags = z.strictObject({
  cases: z.string().min(1),
  model: z.string().min(1),
  trials: z.coerce.number().int().min(1).max(3).default(1),
  "budget-usd": BudgetFlag,
});

/**
 * `devd eval verifier`: runs each case of the verifier eval set `--trials` times (1 to 3) in a
 * new `claude -p` session of `--model`, one trial at a time, within the run's budget (1 USD by
 * default, at most 5) and deadline. It prints one JSON line per trial, then a report that
 * names the model, gives the pass rate and the cost of each case, and ends with the cost line
 * on stderr. A trial passes when the role gives the case's expected outcome.
 */
export async function evalVerifierCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const start = deps.clock.now();
  const parsed = parseCommand(
    args,
    {
      cases: { type: "string" },
      model: { type: "string" },
      trials: { type: "string" },
      "budget-usd": { type: "string" },
    },
    Flags,
    z.tuple([]),
  );
  if (!parsed.ok) {
    deps.err(`devd eval verifier: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const f = parsed.value.flags;
  const cases = loadVerifierCases(f.cases);
  if (!cases.ok) {
    deps.err(`devd eval verifier: ${cases.error}\n`);
    return EXIT_FAIL;
  }
  const guard = await guardOf(deps, start, f.model, f["budget-usd"], "eval verifier");
  if (guard === null) return EXIT_USAGE;
  const runs = cases.value.flatMap((c) =>
    Array.from({ length: f.trials }, (_, i) => ({ c, trial: i + 1 })),
  );
  const trials: VerifierTrial[] = await guard.each(
    runs,
    (r) => `${r.c.name}:${r.trial}`,
    async ({ c, trial }) => {
      const record = await runVerifierTrial(c, trial, {
        claude: deps.env.DEVD_EVAL_CLAUDE ?? "claude",
        model: f.model,
        env: deps.env,
        clock: deps.clock,
        guard,
      });
      deps.out(`${JSON.stringify(record)}\n`);
      return record;
    },
  );
  const cost = Math.round(guard.spent * 1e6) / 1e6;
  deps.out(
    `${JSON.stringify({
      report: true,
      model: f.model,
      ran_on: [...new Set(trials.flatMap((t) => t.ran_on))].sort(),
      cases: perCase(trials),
      cost_usd: cost,
      budget_usd: guard.budget,
    })}\n`,
  );
  const passed = trials.length > 0 && trials.every((t) => t.outcome === "passed");
  return finishGuard(guard, deps.out, deps.err, passed) ? EXIT_OK : EXIT_FAIL;
}
