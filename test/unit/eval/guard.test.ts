/** The eval guard: one ledger, one trial at a time, the price row and the run's deadline. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentCallScope } from "../../../src/core/call-scope.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import {
  BudgetFlag,
  type ClaudeReading,
  EVAL_CLAUDE_ENV,
  type EvalGuard,
  isRefused,
  openGuard,
  type PriceRow,
  readClaudeResult,
  TRIAL_WINDOW_MS,
  tokensUsd,
} from "../../../src/eval/guard.ts";
import { codexLogin, testGuard, writeEvalConfig } from "../../helpers/eval-guard.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A row at list prices of 1 / 0.1 / 2 / 5 USD per million tokens. */
const ROW: PriceRow = { input: 1, cache_read: 0.1, cache_write: 2, output: 5 };
/** Claude Sonnet 5.5 and Claude Opus 5.5 at their published prices, with their 1M / 128K limits. */
const SONNET_55: PriceRow = {
  input: 2,
  cache_read: 0.1,
  cache_write: 4,
  output: 10,
  context_tokens: 1_000_000,
  max_output_tokens: 128_000,
};
const OPUS_55: PriceRow = {
  input: 4,
  cache_read: 0.2,
  cache_write: 8,
  output: 20,
  context_tokens: 1_000_000,
  max_output_tokens: 128_000,
};

/** The value of a flag in a call's arguments. */
const flag = (args: readonly string[], name: string) => args[args.indexOf(name) + 1];

/**
 * One claude call through the guard that reports `report(cap)`: its cap and reading. A null
 * reading is a call with no result record.
 */
async function call(guard: EvalGuard, report: (cap: number) => ClaudeReading) {
  let cap = Number.NaN;
  const res = await guard.claude(
    async (shape) => {
      cap = Number(flag(shape.args(["-p", "--tools", "Bash"]), "--max-budget-usd"));
      return report(cap);
    },
    (r) => r,
  );
  return { refused: isRefused(res), cap };
}

const cost = (usd: number): ClaudeReading => ({ cost_usd: usd, tokens: null });

describe("the ledger", () => {
  test("budget 1, no reserve, calls of 0.45: caps 1, 0.55, 0.1; the third crosses by one response", async () => {
    const guard = testGuard(new FakeClock(), { row: SONNET_55 });
    const caps: number[] = [];
    const ran = await guard.each(
      ["t1", "t2", "t3", "t4", "t5"],
      (t) => t,
      async (t) => {
        const c = await call(guard, () => cost(0.45));
        caps.push(c.cap);
        return t;
      },
    );
    expect(caps).toEqual([1, 0.55, 0.1]);
    expect(ran).toEqual(["t1", "t2", "t3"]);
    expect(guard.spent).toBeCloseTo(1.35, 9);
    expect(guard.stopRecord()).toEqual({
      stopped: "budget",
      spent_usd: 1.35,
      not_run: ["t4", "t5"],
    });
    expect(guard.costLine()).toBe("eval cost: 1.35 USD of 1.00 USD; 3 trials; stopped: budget\n");
  });

  test("Claude Sonnet 5.5 and Claude Opus 5.5 at budget 5: the first call gets cap 5", async () => {
    for (const row of [SONNET_55, OPUS_55]) {
      const guard = testGuard(new FakeClock(), { budget: 5, row });
      const c = await call(guard, () => cost(0.1));
      expect(c.refused).toBe(false);
      expect(c.cap).toBe(5);
    }
  });

  test("a call inside a trial is refused, with no call, once the cap is not above 0", async () => {
    const guard = testGuard(new FakeClock(), { row: ROW });
    await call(guard, () => cost(1));
    let started = false;
    const second = await guard.claude(
      async () => {
        started = true;
        return cost(0);
      },
      (r) => r,
    );
    expect(second).toEqual({ refused: "budget" });
    expect(started).toBe(false);
  });

  test("a run with no stop has no stop line", async () => {
    const guard = testGuard(new FakeClock(), { row: ROW });
    await guard.each([1], String, async () => call(guard, () => cost(0.1)));
    expect(guard.stopRecord()).toBeNull();
    expect(guard.costLine()).toBe("eval cost: 0.10 USD of 1.00 USD; 1 trials; stopped: none\n");
  });
});

describe("the first trial is measured alone", () => {
  /** A run of `n` trials whose first costs `first` and each later one 0.01; the trials that ran. */
  async function runOf(budget: number, n: number, first: number) {
    const guard = testGuard(new FakeClock(), { budget, row: ROW });
    const ids = Array.from({ length: n }, (_, i) => `t${i + 1}`);
    const ran = await guard.each(
      ids,
      (t) => t,
      async (t) => {
        await call(guard, () => cost(t === "t1" ? first : 0.01));
        return t;
      },
    );
    return { guard, ran };
  }

  test("1.20 x 5 trials = 6 > 5: no second trial", async () => {
    const { guard, ran } = await runOf(5, 5, 1.2);
    expect(ran).toEqual(["t1"]);
    expect(guard.stopRecord()).toEqual({
      stopped: "budget",
      spent_usd: 1.2,
      not_run: ["t2", "t3", "t4", "t5"],
    });
    expect(guard.costLine()).toBe(
      "eval cost: 1.20 USD of 5.00 USD; 1 trials; stopped: budget (projected 6.00 USD for 5 trials)\n",
    );
  });

  test("1.00 x 5 trials = 5, not more than 5: the second trial starts", async () => {
    const { ran } = await runOf(5, 5, 1);
    expect(ran).toEqual(["t1", "t2", "t3", "t4", "t5"]);
  });

  test("one planned trial of 4.00 runs to its end", async () => {
    const { guard, ran } = await runOf(5, 1, 4);
    expect(ran).toEqual(["t1"]);
    expect(guard.stopRecord()).toBeNull();
    expect(guard.costLine()).toBe("eval cost: 4.00 USD of 5.00 USD; 1 trials; stopped: none\n");
  });

  test("budget 1, 0.30 x 5 = 1.50: over the budget, not over 5, so the second trial starts", async () => {
    const { ran } = await runOf(1, 5, 0.3);
    expect(ran.slice(0, 2)).toEqual(["t1", "t2"]);
  });
});

describe("prices", () => {
  test("a cache write costs at least an input token", () => {
    const t = { input: 0, cache_read: 0, cache_write: 1_000_000, output: 0 };
    expect(tokensUsd(t, { ...ROW, cache_write: 0.5 })).toBeCloseTo(1, 9);
    expect(tokensUsd(t, ROW)).toBeCloseTo(2, 9);
  });

  test("a row at twice list price: a call the CLI put at its cap is charged twice that", async () => {
    const list: PriceRow = { ...ROW, cache_write: 1.25 };
    const double: PriceRow = { input: 2, cache_read: 0.2, cache_write: 2.5, output: 10 };
    const guard = testGuard(new FakeClock(), { budget: 2, row: double });
    const first = await call(guard, (cap) => {
      // Output tokens that list prices put at the cap.
      const output = (cap * 1e6) / list.output;
      const tokens = { input: 0, cache_read: 0, cache_write: 0, output };
      return { cost_usd: tokensUsd(tokens, list), tokens };
    });
    expect(first.cap).toBe(2);
    expect(guard.spent).toBeCloseTo(4, 6);
    const second = await call(guard, () => cost(0));
    expect(second.refused).toBe(true);
  });

  test("--budget-usd: positive, at most 5", () => {
    expect(BudgetFlag.safeParse("5").success).toBe(true);
    expect(BudgetFlag.safeParse("6").success).toBe(false);
    expect(BudgetFlag.safeParse("0").success).toBe(false);
    expect(BudgetFlag.parse(undefined)).toBeUndefined();
  });

  test("a model with no row opens no guard; a row with or without limits opens one", async () => {
    const clock = new FakeClock();
    const home = writeEvalConfig(tempDir(), "priced", ROW);
    writeEvalConfig(home, "with-limits", SONNET_55);
    const open = (model: string) =>
      openGuard({
        env: { HOME: home },
        clock,
        start: 0,
        budget: undefined,
        claudeModel: model,
        codex: false,
      });
    expect(await open("other")).toEqual({ ok: false, error: "no price for other" });
    for (const alias of ["sonnet", "opus", "haiku[1m]", "claude-sonnet-latest", "latest"]) {
      writeEvalConfig(home, alias, ROW);
      expect(await open(alias)).toEqual({
        ok: false,
        error: `${alias} is an alias: give the exact model id of its price row`,
      });
    }
    for (const model of ["priced", "with-limits"]) {
      const opened = await open(model);
      if (!opened.ok) throw new Error(opened.error);
      expect(opened.value.budget).toBe(1);
    }
  });
});

describe("built-in prices", () => {
  /** A HOME whose config is `config`. */
  const homeWith = (config: unknown) => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
    return home;
  };
  /** The charge of one call that reports no cost and 1M input tokens. */
  async function chargeOfMillionInput(home: string, model: string) {
    const opened = await openGuard({
      env: { HOME: home },
      clock: new FakeClock(),
      start: 0,
      budget: undefined,
      claudeModel: model,
      codex: false,
    });
    if (!opened.ok) throw new Error(opened.error);
    await call(opened.value, () => ({
      cost_usd: 0,
      tokens: { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0 },
    }));
    return opened.value.spent;
  }

  test("a config with no usage opens claude-sonnet-5-5 at its built-in price", async () => {
    expect(await chargeOfMillionInput(homeWith({}), "claude-sonnet-5-5")).toBeCloseTo(2, 9);
  });

  test("a config row replaces the built-in price", async () => {
    const own = { input: 9, cache_read: 0, cache_write: 0, output: 0 };
    const home = homeWith({ usage: { prices: { claude: { "claude-sonnet-5-5": own } } } });
    expect(await chargeOfMillionInput(home, "claude-sonnet-5-5")).toBeCloseTo(9, 9);
  });
});

describe("accounting", () => {
  test("the charge is the larger of the reported cost and the tokens at the row's prices", async () => {
    const guard = testGuard(new FakeClock(), { row: ROW });
    // 50k input tokens at 1 USD per million: 0.05.
    await call(guard, () => ({
      cost_usd: 0.01,
      tokens: { input: 50_000, cache_read: 0, cache_write: 0, output: 0 },
    }));
    expect(guard.spent).toBeCloseTo(0.05, 9);
    await call(guard, () => ({
      cost_usd: 0.1,
      tokens: { input: 1, cache_read: 0, cache_write: 0, output: 0 },
    }));
    expect(guard.spent).toBeCloseTo(0.15, 6);
  });

  test("a call with no result is charged its whole cap and stops the run", async () => {
    const guard = testGuard(new FakeClock(), { row: ROW });
    await call(guard, () => cost(0.2));
    const killed = await call(guard, () => null);
    expect(killed.cap).toBe(0.8);
    expect(guard.spent).toBeCloseTo(1, 9);
    expect(guard.stopped).toBe("budget");
    expect((await call(guard, () => cost(0))).refused).toBe(true);
  });

  test("a call that throws is charged its whole cap; the run stops and makes no later call", async () => {
    const guard = testGuard(new FakeClock(), { budget: 5, row: ROW });
    await expect(
      guard.claude(
        async () => {
          throw new Error("spawn failed");
        },
        () => cost(0),
      ),
    ).rejects.toThrow("spawn failed");
    expect(guard.spent).toBeCloseTo(5, 9);
    expect(guard.stopped).toBe("budget");
    let started = false;
    await guard.claude(
      async () => {
        started = true;
        return cost(0);
      },
      (r) => r,
    );
    expect(started).toBe(false);
  });

  test("a trial's cost and arguments are its own calls", async () => {
    const guard = testGuard(new FakeClock(), { row: ROW });
    const costs = await guard.each([0.1, 0.2], String, async (usd) => {
      await call(guard, () => cost(usd));
      await call(guard, () => cost(usd));
      return guard.trialCost();
    });
    expect(costs.map((c) => c.cost_usd.toFixed(2))).toEqual(["0.20", "0.40"]);
    expect(costs.map((c) => c.claude_args.map((a) => flag(a, "--max-budget-usd")))).toEqual([
      ["1", "0.9"],
      ["0.8", "0.6"],
    ]);
  });

  test("the result record: the json object or the last stream-json result line", () => {
    expect(readClaudeResult(JSON.stringify({ total_cost_usd: 0.4 }))).toEqual({
      cost_usd: 0.4,
      tokens: null,
    });
    const stream = [
      { type: "system" },
      { type: "result", total_cost_usd: 0.1, usage: { input_tokens: 3, output_tokens: 4 } },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n");
    expect(readClaudeResult(stream)).toEqual({
      cost_usd: 0.1,
      tokens: { input: 3, cache_read: 0, cache_write: 0, output: 4 },
    });
    expect(readClaudeResult(JSON.stringify({ type: "result" }))).toBeNull();
    expect(readClaudeResult("killed")).toBeNull();
  });
});

describe("the call shape", () => {
  test("the exact model, no settings, the cap and the eval environment; the caller's own values are dropped", async () => {
    const guard = testGuard(new FakeClock(), { row: ROW, model: "m-1" });
    let args: string[] = [];
    let env: Record<string, string> = {};
    await guard.claude(
      async (shape) => {
        args = shape.args([
          "--model",
          "other",
          "--fallback-model",
          "x",
          "-p",
          "--setting-sources",
          "user",
          "--max-budget-usd",
          "9",
          "--tools",
          "Bash,Read",
        ]);
        env = shape.env({ HOME: "/h", DISABLE_COMPACT: "0" });
        return cost(0);
      },
      (r) => r,
    );
    expect(args).toEqual([
      "--model",
      "m-1",
      "--setting-sources",
      "",
      "--max-budget-usd",
      "1",
      "-p",
      "--tools",
      "Bash,Read",
    ]);
    expect(env).toEqual({
      HOME: "/h",
      DISABLE_COMPACT: "1",
      DISABLE_AUTO_COMPACT: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    expect(Object.keys(EVAL_CLAUDE_ENV)).toHaveLength(3);
  });

  test("a call with no --tools list, or with a subagent tool, is not started", async () => {
    for (const own of [["-p"], ["--tools", "Bash,Task"], ["--tools", "Agent", "-p"]]) {
      // Each on its own run: a call that throws is charged the whole budget.
      const guard = testGuard(new FakeClock(), { row: ROW });
      await expect(
        guard.claude(
          async (shape) => {
            shape.args(own);
            return cost(0);
          },
          (r) => r,
        ),
      ).rejects.toThrow("an eval claude call");
    }
  });

  test("codex: a forced ChatGPT login after exec and no API key", () => {
    const guard = testGuard(new FakeClock(), { model: null });
    const shape = guard.codex();
    if (shape === null) throw new Error("no shape");
    expect(shape.args(["exec", "-m", "x", "-"])).toEqual([
      "exec",
      "-c",
      'forced_login_method="chatgpt"',
      "-m",
      "x",
      "-",
    ]);
    expect(shape.env({ HOME: "/h", OPENAI_API_KEY: "k", CODEX_API_KEY: "k" })).toEqual({
      HOME: "/h",
    });
  });

  test("codex login: anything but a ChatGPT login opens no guard", async () => {
    const clock = new FakeClock();
    const calls: RunRequest[] = [];
    const open = (status: string) =>
      openGuard({
        env: { HOME: tempDir(), OPENAI_API_KEY: "k" },
        clock,
        start: 0,
        budget: undefined,
        codex: true,
        exec: codexLogin(status, calls),
      });
    expect((await open("Logged in using ChatGPT")).ok).toBe(true);
    expect(await open("Logged in using an API key")).toEqual({
      ok: false,
      error: "codex cost cannot be bounded: use a ChatGPT login",
    });
    expect(calls.map((c) => [c.cmd, ...(c.args ?? [])])).toEqual([
      ["codex", "login", "status"],
      ["codex", "login", "status"],
    ]);
    expect(calls[0]?.env?.OPENAI_API_KEY).toBeUndefined();
  });
});

describe("time", () => {
  test("trials of 250 s: the third starts at 500 s, the fourth is not run; stopped on time", async () => {
    const clock = new FakeClock(1_000);
    const guard = testGuard(clock, { model: null });
    const starts: number[] = [];
    await guard.each(
      ["a", "b", "c", "d"],
      (x) => x,
      async () => {
        starts.push(clock.now() - 1_000);
        clock.advance(250_000);
      },
    );
    expect(starts).toEqual([0, 250_000, 500_000]);
    expect(guard.stopRecord()).toEqual({ stopped: "time", spent_usd: 0, not_run: ["d"] });
    expect(guard.codex()).toBeNull();
  });

  test("every trial process ends by start + 540 s; every cleanup by start + 595 s", () => {
    const clock = new FakeClock(1_000);
    const guard = testGuard(clock, { model: null });
    expect(guard.limit(120_000)).toBe(120_000);
    clock.advance(TRIAL_WINDOW_MS - 1_000);
    expect(guard.limit(120_000)).toBe(1_000);
    expect(guard.cleanupLimit(120_000)).toBe(56_000);
    clock.advance(10_000);
    expect(guard.limit(120_000)).toBe(1);
    expect(guard.mayCall()).toBe(false);
    expect(guard.stopped).toBe("time");
  });

  test("a trial that reaches the deadline stops the run on time, even when it is the last", async () => {
    const clock = new FakeClock(0);
    const guard = testGuard(clock, { model: null });
    await guard.each(
      ["only"],
      (x) => x,
      async () => clock.advance(TRIAL_WINDOW_MS),
    );
    expect(guard.stopRecord()).toEqual({ stopped: "time", spent_usd: 0, not_run: [] });
    expect(guard.costLine()).toContain("stopped: time");
  });

  test("a trial's call scope aborts at the deadline; a cleanup's at the cleanup deadline", async () => {
    const clock = new FakeClock(0);
    const guard = testGuard(clock, { model: null });
    const seen: boolean[] = [];
    await guard.each(
      ["a"],
      (x) => x,
      async () => {
        const trial = currentCallScope()?.signal;
        clock.advance(TRIAL_WINDOW_MS - 1);
        seen.push(trial?.aborted ?? true);
        clock.advance(1);
        seen.push(trial?.aborted ?? false);
        await guard.cleanup(async () => {
          const cleanup = currentCallScope()?.signal;
          seen.push(cleanup?.aborted ?? true);
          clock.advance(55_000);
          seen.push(cleanup?.aborted ?? false);
        });
      },
    );
    expect(seen).toEqual([false, true, false, true]);
  });

  test("a stalled codex login check ends after 10 s and opens no guard", async () => {
    const clock = new FakeClock(0);
    const limits: number[] = [];
    const opened = await openGuard({
      env: { HOME: tempDir() },
      clock,
      start: 0,
      budget: undefined,
      codex: true,
      exec: async (req) => {
        limits.push(req.timeoutMs);
        clock.advance(req.timeoutMs);
        return ok({
          pid: 1,
          exitCode: null,
          signal: "SIGKILL",
          timedOut: true,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: req.timeoutMs,
        });
      },
    });
    expect(opened.ok).toBe(false);
    expect(limits).toEqual([10_000]);
    expect(clock.now()).toBe(10_000);
  });
});
