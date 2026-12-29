import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { MemoryLogger } from "../core/log.ts";
import { run } from "../core/run.ts";
import { BudgetFlag, finishGuard, isRefused, openGuard, readRun } from "../eval/guard.ts";
import {
  grade,
  ReleaseCase,
  type ReleaseOutput,
  validateReleaseCase,
  writeShims,
} from "../eval/release-case.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE =
  "usage: devd eval release --case <file> --role-file <file> --model <id> [--repeat <n>] [--budget-usd <n>]\n";
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

const Flags = z.strictObject({
  case: z.string().min(1),
  "role-file": z.string().min(1),
  model: z.string().min(1),
  repeat: z.coerce.number().int().min(1).max(20).optional(),
  "budget-usd": BudgetFlag,
});

/** Every line the shims logged, in order. */
function readLog(dir: string): string[] {
  const file = join(dir, "calls.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
}

/** The shimmed command lines of a log. A line no entry answers was not a step of the case. */
const shimmedOf = (log: readonly string[], shimmed: ReadonlySet<string>): string[] =>
  log.filter((l) => shimmed.has(l));

/** The `result` text of a `claude --output-format json` stdout; empty when there is none. */
function reportOf(stdout: string): string {
  try {
    const v = z.object({ result: z.string() }).safeParse(JSON.parse(stdout));
    return v.success ? v.data.result : "";
  } catch {
    return "";
  }
}

/**
 * `devd eval release`: runs a release role file with a real `claude -p` on a case's recipe. The
 * `git`, `gh` and `curl` on its PATH are shims that log each call and answer from the case; any
 * other call of them exits 127. A code grader checks the logged commands. Exit 0 when every run
 * passes, 1 when one fails, 2 for a bad case or flags.
 */
export async function evalReleaseCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const start = deps.clock.now();
  const parsed = parseCommand(
    args,
    {
      case: { type: "string" },
      "role-file": { type: "string" },
      model: { type: "string" },
      repeat: { type: "string" },
      "budget-usd": { type: "string" },
    },
    Flags,
    z.tuple([]),
  );
  if (!parsed.ok) {
    deps.err(`devd eval release: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const f = parsed.value.flags;
  let c: ReleaseCase;
  let role: string;
  try {
    c = ReleaseCase.parse(JSON.parse(readFileSync(f.case, "utf8")));
    validateReleaseCase(c);
    role = readFileSync(f["role-file"], "utf8");
  } catch (e) {
    deps.err(`devd eval release: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_USAGE;
  }
  const opened = await openGuard({
    env: deps.env,
    clock: deps.clock,
    start,
    budget: f["budget-usd"],
    claudeModel: f.model,
    codex: false,
  });
  if (!opened.ok) {
    deps.err(`devd eval release: ${opened.error}\n`);
    return EXIT_USAGE;
  }
  const guard = opened.value;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
  const trials = Array.from({ length: f.repeat ?? 1 }, (_, i) => i + 1);
  let allPassed = true;
  await guard.each(
    trials,
    (t) => `${c.name}:${t}`,
    async (trial) => {
      const root = devdTemp("release-eval", pidOwner());
      const work = join(root, "work");
      mkdirSync(work);
      try {
        writeShims(join(root, "shim"), c);
        const called = await guard.claude(
          (shape, limit) =>
            run(
              {
                cmd: deps.env.DEVD_EVAL_CLAUDE ?? "claude",
                args: shape.args([
                  "-p",
                  "--output-format",
                  "json",
                  "--no-session-persistence",
                  "--system-prompt",
                  role,
                  "--tools",
                  "Bash",
                  "--allowedTools",
                  "Bash",
                  "--",
                  `Run this release recipe.\n\n${c.recipe}`,
                ]),
                purpose: `release eval case ${c.name}`,
                timeoutMs: limit(c.timeout_ms),
                maxOutputBytes: MAX_OUTPUT_BYTES,
                cwd: work,
                env: shape.env({ ...env, PATH: `${join(root, "shim", "bin")}:${env.PATH ?? ""}` }),
              },
              { clock: deps.clock, logger: new MemoryLogger(deps.clock) },
            ),
          readRun,
        );
        let findings: string[];
        let calls: string[] = [];
        if (isRefused(called)) findings = [`the eval run stopped: ${called.refused}`];
        else if (!called.ok) findings = ["the model did not start"];
        else if (called.value.timedOut) findings = ["the run reached its time limit"];
        else {
          const logged = readLog(join(root, "shim"));
          calls = shimmedOf(logged, new Set(Object.keys(c.shim)));
          const out: ReleaseOutput = { calls, logged, message: reportOf(called.value.stdout) };
          findings = grade(c, out);
        }
        if (findings.length > 0) allPassed = false;
        deps.out(
          `${JSON.stringify({
            case: c.name,
            trial,
            outcome: findings.length === 0 ? "passed" : "failed",
            findings,
            calls,
            ...guard.trialCost(),
          })}\n`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  return finishGuard(guard, deps.out, deps.err, allPassed) ? EXIT_OK : EXIT_FAIL;
}
