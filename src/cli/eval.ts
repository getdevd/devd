import { readFileSync } from "node:fs";
import { z } from "zod";
import { BudgetFlag, finishGuard, openGuard } from "../eval/guard.ts";
import { codexJudge } from "../eval/replay-judge.ts";
import {
  type CaseRecord,
  DEFAULT_CASE_TIMEOUT_MS,
  failed,
  loadCases,
  reportOf,
  roleText,
  runCase,
} from "../eval/role.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE =
  "usage: devd eval role em|tl|planner --cases <dir> --model <id> [--budget-usd <n>] [--arm old|new] [--repeat <n>] [--role-file <path>]\n";

const Flags = z.strictObject({
  cases: z.string().min(1),
  model: z.string().min(1),
  "budget-usd": BudgetFlag,
  arm: z.enum(["old", "new"]).optional(),
  repeat: z.coerce.number().int().min(1).max(20).optional(),
  "role-file": z.string().min(1).optional(),
});
const Positionals = z.tuple([z.enum(["em", "tl", "planner"])]);

/** The case deadline from `DEVD_EVAL_CASE_TIMEOUT_MS` (a test hook); an unusable value gives the default. */
function timeoutOf(value: string | undefined): number {
  const ms = Number(value);
  return Number.isInteger(ms) && ms > 0 ? ms : DEFAULT_CASE_TIMEOUT_MS;
}

/** The text of `--role-file`, or the error. */
function roleFileText(path: string | undefined): string | undefined | { readonly error: string } {
  if (path === undefined) return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    return { error: `cannot read ${path}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * `devd eval role`: runs each case `--repeat` times in a new `claude -p` session of `--model`,
 * one at a time within the run's budget and deadline, and prints one JSON line per run, then the
 * report. `--role-file` replaces `roles/<role>.md`; `--arm` sets how a case's decisions reach
 * the run.
 */
export async function evalRoleCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const start = deps.clock.now();
  const parsed = parseCommand(
    args,
    {
      cases: { type: "string" },
      model: { type: "string" },
      "budget-usd": { type: "string" },
      arm: { type: "string" },
      repeat: { type: "string" },
      "role-file": { type: "string" },
    },
    Flags,
    Positionals,
  );
  if (!parsed.ok) {
    deps.err(`devd eval role: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const [role] = parsed.value.positionals;
  const { arm, repeat } = parsed.value.flags;
  const cases = loadCases(parsed.value.flags.cases);
  if (!cases.ok) {
    deps.err(`devd eval role: ${cases.error}\n`);
    return EXIT_FAIL;
  }
  const roleMain = roleFileText(parsed.value.flags["role-file"]);
  if (typeof roleMain === "object") {
    deps.err(`devd eval role: ${roleMain.error}\n`);
    return EXIT_FAIL;
  }
  const judged = cases.value.some((c) => c.reference_answer !== undefined);
  const opened = await openGuard({
    env: deps.env,
    clock: deps.clock,
    start,
    budget: parsed.value.flags["budget-usd"],
    claudeModel: parsed.value.flags.model,
    codex: judged,
    exec: deps.evalCodex,
  });
  if (!opened.ok) {
    deps.err(`devd eval role: ${opened.error}\n`);
    return EXIT_USAGE;
  }
  const guard = opened.value;
  const ctx = {
    claude: deps.env.DEVD_EVAL_CLAUDE ?? "claude",
    role,
    systemPrompt: roleText(role, roleMain),
    env: deps.env,
    clock: deps.clock,
    timeoutMs: timeoutOf(deps.env.DEVD_EVAL_CASE_TIMEOUT_MS),
    guard,
    arm,
    judge: judged
      ? codexJudge({ clock: deps.clock, env: deps.env, guard, exec: deps.evalCodex })
      : undefined,
  };
  const runs = cases.value.flatMap((c) =>
    Array.from({ length: repeat ?? 1 }, (_, i) => ({ c, trial: i + 1 })),
  );
  const records: CaseRecord[] = await guard.each(
    runs,
    (r) => (repeat === undefined ? r.c.name : `${r.c.name}:${r.trial}`),
    async ({ c, trial }) => {
      const record = await runCase(c, repeat === undefined ? ctx : { ...ctx, trial });
      deps.out(`${JSON.stringify(record)}\n`);
      return record;
    },
  );
  const report = reportOf(records, arm);
  deps.out(`${JSON.stringify(report)}\n`);
  return finishGuard(guard, deps.out, deps.err, !records.some(failed)) ? EXIT_OK : EXIT_FAIL;
}
