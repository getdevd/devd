import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../../src/core/clock.ts";
import { ok, type Result } from "../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../src/core/run.ts";
import { EvalGuard, type PriceRow } from "../../src/eval/guard.ts";

/** A price row whose tokens cost nothing. */
const FREE_ROW: PriceRow = { input: 0, cache_read: 0, cache_write: 0, output: 0 };

/**
 * A guard that starts now on `clock`: budget 1 USD and a free `test` model by default. `model:
 * null` gives a run that calls no claude. A fake claude result must report `total_cost_usd`, or
 * the call is charged the whole budget.
 */
export function testGuard(
  clock: Clock,
  o: { budget?: number; row?: PriceRow; model?: string | null } = {},
): EvalGuard {
  return new EvalGuard({
    clock,
    budget: o.budget ?? 1,
    start: clock.now(),
    model: o.model === null ? undefined : { name: o.model ?? "test", row: o.row ?? FREE_ROW },
  });
}

/** The model of `writeEvalConfig`'s price row. */
export const EVAL_TEST_MODEL = "test-model";

/** Adds a price row for `model` to `<home>/.devd/config.json`; returns `home`. */
export function writeEvalConfig(home: string, model = EVAL_TEST_MODEL, row: PriceRow = FREE_ROW) {
  mkdirSync(join(home, ".devd"), { recursive: true });
  const path = join(home, ".devd", "config.json");
  const config = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const claude = config.usage?.prices?.claude ?? {};
  config.usage = { ...config.usage, prices: { claude: { ...claude, [model]: row } } };
  writeFileSync(path, JSON.stringify(config));
  return home;
}

/** A codex fake for the login check: a ChatGPT login, or `status` as its output. */
export const codexLogin =
  (status = "Logged in using ChatGPT", calls: RunRequest[] = []) =>
  async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
    calls.push(req);
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: `${status}\n`,
      stderr: "",
      truncated: false,
      durationMs: 1,
    });
  };
