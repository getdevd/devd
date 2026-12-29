/**
 * The limits of one paid eval run, in code: one trial at a time, one budget in USD for every
 * `claude` call, a ChatGPT login for every `codex` call, and one deadline for the run.
 *
 * Budget. Before each `claude` call, `cap = budget - spent`. The call gets `--max-budget-usd
 * <cap>`; the CLI checks it after each model turn, so the turn that crosses the cap still runs, and
 * a run can pass its budget by the cost of that one response. Nothing reserves it in advance: at
 * a model's full context and output it is 5.28 USD on Claude Sonnet 5.5 and 10.56 USD on Claude
 * Opus 5.5, more than the 5 USD limit, so a reserve would stop every call; an eval turn is far
 * smaller. After the call, `spent` grows by the larger of the reported cost and the reported tokens
 * at the row's prices. A call with no result is charged its whole cap, and the run stops: its real
 * cost is not known. When `cap <= 0`, no call is made and no other trial starts.
 *
 * First trial. After the first trial of a run that plans more than one, the run stops when that
 * trial's cost times the planned trials is more than `MAX_BUDGET_USD`.
 */
import { join } from "node:path";
import { z } from "zod";
import { inCallScope } from "../core/call-scope.ts";
import type { Clock } from "../core/clock.ts";
import { describeConfigError, devdHome, loadConfig, priceTable } from "../core/config.ts";
import { MemoryLogger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { RunError, RunOutput, RunRequest, run } from "../core/run.ts";
import { startCodex } from "../gates/review/codex.ts";
import type { ProcessShape } from "../gates/review/reviewer.ts";

/** The budget of a run when `--budget-usd` is not given. */
const DEFAULT_BUDGET_USD = 1;
/** The largest budget a run may be given. */
const MAX_BUDGET_USD = 5;
/** No trial process runs, and no trial starts, past this time from the command's entry. */
export const TRIAL_WINDOW_MS = 540_000;
/** Every cleanup ends by this time from the command's entry. */
const CLEANUP_WINDOW_MS = 595_000;
/** The limit of `codex login status`. */
const PREFLIGHT_MS = 10_000;

/** The `--budget-usd` flag value: a positive number of USD, at most `MAX_BUDGET_USD`. */
export const BudgetFlag = z.coerce.number().positive().max(MAX_BUDGET_USD).optional();

/** The environment of every eval `claude` call: no compaction and no side requests. */
export const EVAL_CLAUDE_ENV: Readonly<Record<string, string>> = {
  DISABLE_COMPACT: "1",
  DISABLE_AUTO_COMPACT: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
};
/** Every eval `codex` call refuses any login but ChatGPT. */
const CODEX_LOGIN = ["-c", 'forced_login_method="chatgpt"'];
/** A `codex` call never gets these: an API key bills in USD, which nothing bounds. */
const CODEX_KEYS = ["OPENAI_API_KEY", "CODEX_API_KEY"];
const CHATGPT_LOGIN = "Logged in using ChatGPT";
/** Tools that start a subagent, which could use another model. */
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
/** Flags the guard sets itself; a caller's own value is dropped with its argument. */
const GUARD_FLAGS = new Set([
  "--model",
  "--fallback-model",
  "--setting-sources",
  "--max-budget-usd",
]);

/**
 * A price row of `usage.prices.claude`: USD per million tokens. A row may also hold the model's
 * `context_tokens` and `max_output_tokens`; the guard does not read them.
 */
export type PriceRow = {
  readonly input: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly output: number;
  readonly context_tokens?: number | undefined;
  readonly max_output_tokens?: number | undefined;
};

/** The tokens of one call, by price class. `input` excludes cached input. */
export type Tokens = {
  readonly input: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly output: number;
};

/** The tokens at the row's prices; a cache write costs at least an input token. */
export const tokensUsd = (t: Tokens, r: PriceRow): number =>
  (t.input * r.input +
    t.cache_read * r.cache_read +
    t.cache_write * Math.max(r.input, r.cache_write) +
    t.output * r.output) /
  1e6;

/** What a `claude` call reported in its result record; null when it has none. */
export type ClaudeReading = { readonly cost_usd: number; readonly tokens: Tokens | null } | null;

const Count = z.number().nonnegative().catch(0);
const ResultRecord = z.looseObject({
  total_cost_usd: z.number().nonnegative(),
  usage: z
    .looseObject({
      input_tokens: Count,
      cache_read_input_tokens: Count,
      cache_creation_input_tokens: Count,
      output_tokens: Count,
    })
    .optional(),
});

/** The one object of `--output-format json`. */
const Whole = z.looseObject({});
/** The `result` line of `--output-format stream-json`. */
const StreamResult = z.looseObject({ type: z.literal("result") });

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * The cost and tokens of a `claude` stdout: the `json` output object, or the last `result` line
 * of `stream-json`. A record with no `total_cost_usd` counts as none.
 */
export function readClaudeResult(stdout: string): ClaudeReading {
  const whole = parse(stdout);
  const json = Whole.safeParse(whole).success
    ? whole
    : stdout
        .split("\n")
        .reverse()
        .map(parse)
        .find((v) => StreamResult.safeParse(v).success);
  const r = ResultRecord.safeParse(json);
  if (!r.success) return null;
  const u = r.data.usage;
  return {
    cost_usd: r.data.total_cost_usd,
    tokens:
      u === undefined
        ? null
        : {
            input: u.input_tokens,
            cache_read: u.cache_read_input_tokens,
            cache_write: u.cache_creation_input_tokens,
            output: u.output_tokens,
          },
  };
}

/** Why a run stopped before all its trials ran. */
export type Stop = "budget" | "time";

/** The stop line of a run, and the `stopped` field of a suite report. */
export const StopRecord = z.strictObject({
  stopped: z.enum(["budget", "time"]),
  spent_usd: z.number().nonnegative(),
  not_run: z.array(z.string()),
});
export type StopRecord = z.infer<typeof StopRecord>;

/** What one trial spent, for its record. */
export type TrialCost = { readonly cost_usd: number; readonly claude_args: string[][] };

/** A claude call the guard refused: the run has stopped. */
export type Refused = { readonly refused: Stop };
export const isRefused = (v: unknown): v is Refused =>
  typeof v === "object" && v !== null && "refused" in v;

/** The result of a call that must not be refused: a refusal is the trial's error. */
export function unrefused<T>(v: T | Refused): T {
  if (isRefused(v)) throw new Error(`the eval run stopped: ${v.refused}`);
  return v;
}

/** The reading of a started process: its stdout's result record; none when it did not start. */
export const readRun = (r: Result<RunOutput, RunError>): ClaudeReading =>
  r.ok ? readClaudeResult(r.value.stdout) : null;

/** A cap as the CLI reads it: rounded down to a millionth of a USD. */
const roundCap = (usd: number): number => Math.floor(usd * 1e6 + 1e-6) / 1e6;

/** The arguments of a `--tools` list: the words that follow it up to the next flag. */
function toolsOf(args: readonly string[]): string[] | null {
  const at = args.indexOf("--tools");
  if (at < 0) return null;
  const words: string[] = [];
  for (const a of args.slice(at + 1)) {
    if (a.startsWith("--")) break;
    words.push(...a.split(/[\s,]+/).filter((w) => w !== ""));
  }
  return words;
}

/** The args of a call as a record keeps them: without the system prompt. */
function recorded(args: readonly string[]): string[] {
  const at = args.indexOf("--system-prompt");
  return at < 0 ? [...args] : [...args.slice(0, at), ...args.slice(at + 2)];
}

const defined = (env: Readonly<Record<string, string | undefined>>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
};

/** A guard's settings. `model` is the `claude` model of the run; unset: the run calls no claude. */
type GuardSettings = {
  readonly clock: Clock;
  readonly budget: number;
  readonly start: number;
  readonly model?: { readonly name: string; readonly row: PriceRow } | undefined;
};

/** The ledger and the deadline of one eval run. */
export class EvalGuard {
  readonly budget: number;
  readonly deadline: number;
  readonly cleanupDeadline: number;
  readonly model: string | null;
  readonly #row: PriceRow | null;
  readonly #clock: Clock;
  spent = 0;
  stopped: Stop | null = null;
  trials = 0;
  readonly notRun: string[] = [];
  #trial: { cost: number; args: string[][] } = { cost: 0, args: [] };
  /** True once a trial's scope ended at the deadline, by the clock or by its timer. */
  #deadlineReached = false;
  /** The first trial's cost times the planned trials, when that stopped the run. */
  #projected: { usd: number; trials: number } | null = null;

  constructor(s: GuardSettings) {
    this.#clock = s.clock;
    this.budget = s.budget;
    this.deadline = s.start + TRIAL_WINDOW_MS;
    this.cleanupDeadline = s.start + CLEANUP_WINDOW_MS;
    this.model = s.model?.name ?? null;
    this.#row = s.model?.row ?? null;
  }

  /** The limit of a trial process: its own, cut at the deadline. */
  limit(ownMs: number): number {
    return Math.max(1, Math.min(ownMs, this.deadline - this.#clock.now()));
  }

  /** The limit of a cleanup process: its own, cut at the cleanup deadline. */
  cleanupLimit(ownMs: number): number {
    return Math.max(1, Math.min(ownMs, this.cleanupDeadline - this.#clock.now()));
  }

  /** False, and the run stopped, when the deadline has passed. */
  #inTime(): boolean {
    if (this.stopped !== null) return false;
    if (this.#clock.now() < this.deadline) return true;
    this.stopped = "time";
    return false;
  }

  /** The cap of the next `claude` call, or null with the run stopped. */
  #cap(): number | null {
    if (!this.#inTime()) return null;
    const cap = roundCap(this.budget - this.spent);
    if (cap > 0) return cap;
    this.stopped = "budget";
    return null;
  }

  /** True when a model call may start now: the run has not stopped and has time and budget. */
  mayCall(): boolean {
    return this.model === null ? this.#inTime() : this.#cap() !== null;
  }

  /**
   * Runs `run` on each item in order, one at a time. When a trial may not start (the deadline,
   * or no budget for a `claude` call), it and every later item go to `notRun`. Each trial runs in
   * a call scope that ends at the deadline: every process it starts is killed then, whatever its
   * own limit. A trial that reaches the deadline stops the run on time. After the first trial,
   * the run stops on budget when that trial's cost times `items.length` is more than
   * `MAX_BUDGET_USD`.
   */
  async each<T, R>(
    items: readonly T[],
    id: (item: T) => string,
    run: (item: T) => Promise<R>,
  ): Promise<R[]> {
    const results: R[] = [];
    for (const [i, item] of items.entries()) {
      if (!this.mayCall()) {
        this.notRun.push(...items.slice(i).map(id));
        break;
      }
      this.trials++;
      this.#trial = { cost: 0, args: [] };
      results.push(await this.#until(this.deadline, "eval trial", () => run(item)));
      this.#inTime();
      if (this.#deadlineReached) this.stopped ??= "time";
      if (i === 0) this.#project(items.length);
    }
    return results;
  }

  /** Stops the run when the first trial's cost times the planned trials is over the limit. */
  #project(planned: number): void {
    const usd = this.#trial.cost * planned;
    if (planned < 2 || usd <= MAX_BUDGET_USD) return;
    this.#projected = { usd, trials: planned };
    this.stopped ??= "budget";
  }

  /**
   * Runs a trial's cleanup in a call scope that ends at the cleanup deadline: its processes
   * outlive the trial deadline, and none outlives the cleanup deadline.
   */
  cleanup<T>(body: () => Promise<T>): Promise<T> {
    return this.#until(this.cleanupDeadline, "eval cleanup", body, false);
  }

  /** Runs `body` in a call scope whose signal aborts at `at`: run() kills its children then. */
  async #until<T>(at: number, label: string, body: () => Promise<T>, trial = true): Promise<T> {
    const controller = new AbortController();
    const limitMs = Math.max(0, at - this.#clock.now());
    const cancel = this.#clock.timer(limitMs, () => controller.abort());
    if (limitMs === 0) controller.abort();
    try {
      return await inCallScope({ signal: controller.signal, label, limitMs }, body);
    } finally {
      cancel();
      if (trial && controller.signal.aborted) this.#deadlineReached = true;
    }
  }

  /** What the current trial has spent so far, for its record. */
  trialCost(): TrialCost {
    return { cost_usd: this.#trial.cost, claude_args: this.#trial.args.map((a) => [...a]) };
  }

  /**
   * The shape of one `claude` call: the exact model, no settings, the cap, and the eval
   * environment. Throws when the call's `--tools` list is missing or can start a subagent.
   */
  #claudeShape(cap: number, model: string): ProcessShape {
    return {
      args: (own) => {
        const tools = toolsOf(own);
        if (tools === null) throw new Error("an eval claude call needs a --tools list");
        if (tools.some((t) => SUBAGENT_TOOLS.has(t)))
          throw new Error("an eval claude call may not have a subagent tool");
        const kept: string[] = [];
        for (let i = 0; i < own.length; i++) {
          const a = own[i] ?? "";
          if (GUARD_FLAGS.has(a)) i++;
          else kept.push(a);
        }
        const args = [
          "--model",
          model,
          "--setting-sources",
          "",
          "--max-budget-usd",
          String(cap),
          ...kept,
        ];
        this.#trial.args.push(recorded(args));
        return args;
      },
      env: (base) => ({ ...defined(base), ...EVAL_CLAUDE_ENV }),
    };
  }

  /**
   * One `claude` call through the ledger. Refused, with no call, when the run has stopped or
   * the cap is not above 0. Else `call` gets the shape and the time left, and the call is
   * charged by what `read` finds in its result.
   */
  async claude<T>(
    call: (shape: ProcessShape, timeoutMs: (ownMs: number) => number) => Promise<T>,
    read: (result: T) => ClaudeReading,
  ): Promise<T | Refused> {
    const model = this.model;
    const row = this.#row;
    if (model === null || row === null) throw new Error("this eval run has no claude model");
    const cap = this.#cap();
    if (cap === null) return { refused: this.stopped ?? "budget" };
    let reading: ClaudeReading = null;
    try {
      const result = await call(this.#claudeShape(cap, model), (ms) => this.limit(ms));
      reading = read(result);
      return result;
    } finally {
      if (reading === null) this.stopped ??= "budget";
      const charge =
        reading === null
          ? cap
          : Math.max(
              reading.cost_usd,
              reading.tokens === null ? 0 : tokensUsd(reading.tokens, row),
            );
      this.spent += charge;
      this.#trial.cost += charge;
    }
  }

  /** The shape of a `codex` call, or null with the run stopped: a ChatGPT login and no API key. */
  codex(): ProcessShape | null {
    if (!this.#inTime()) return null;
    return codexShape;
  }

  /** The stop line, or null when every trial ran. */
  stopRecord(): StopRecord | null {
    if (this.stopped === null && this.notRun.length === 0) return null;
    return {
      stopped: this.stopped ?? "time",
      spent_usd: Math.round(this.spent * 1e6) / 1e6,
      not_run: [...this.notRun],
    };
  }

  /** The cost line every paid run ends with on stderr. */
  costLine(): string {
    const stop = this.stopRecord()?.stopped ?? "none";
    const p = this.#projected;
    const why = p === null ? "" : ` (projected ${p.usd.toFixed(2)} USD for ${p.trials} trials)`;
    return `eval cost: ${this.spent.toFixed(2)} USD of ${this.budget.toFixed(2)} USD; ${this.trials} trials; stopped: ${stop}${why}\n`;
  }
}

/** Every codex call of an eval: a forced ChatGPT login and no API key in its environment. */
const codexShape: ProcessShape = {
  args: (own) => {
    const at = own.indexOf("exec");
    return at < 0
      ? [...CODEX_LOGIN, ...own]
      : [...own.slice(0, at + 1), ...CODEX_LOGIN, ...own.slice(at + 1)];
  },
  env: (base) => {
    const env = defined(base);
    for (const k of CODEX_KEYS) delete env[k];
    return env;
  },
};

/**
 * A model name the claude CLI resolves itself, so the model it runs can change while the price
 * row stays: its short names and any `-latest` id.
 */
const isAlias = (model: string): boolean =>
  /^(default|best|latest|opus|sonnet|haiku|opusplan)(\[[^\]]*\])?$/.test(model) ||
  model.endsWith("-latest");

/** Starts a process; `run` in production, a fake in a test. */
export type Exec = (req: RunRequest, deps: Parameters<typeof run>[1]) => ReturnType<typeof run>;

/** What a paid command needs to open its guard. */
export type GuardRequest = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clock: Clock;
  /** The command's entry time. */
  readonly start: number;
  readonly budget: number | undefined;
  /** The `claude` model of the run; unset: it calls no claude. */
  readonly claudeModel?: string | undefined;
  /** True when the run can call `codex`: the login is checked first. */
  readonly codex: boolean;
  /** Starts `codex login status`; default `run`. */
  readonly exec?: Exec | undefined;
};

/**
 * Opens the guard of a paid run, or says why the run may not start: no complete price row for
 * its claude model, or no ChatGPT login for its codex calls.
 */
export async function openGuard(req: GuardRequest): Promise<Result<EvalGuard, string>> {
  let model: GuardSettings["model"];
  if (req.claudeModel !== undefined) {
    const config = loadConfig(join(devdHome(req.env), "config.json"));
    if (!config.ok) return err(describeConfigError(config.error));
    if (isAlias(req.claudeModel))
      return err(`${req.claudeModel} is an alias: give the exact model id of its price row`);
    const row = priceTable(config.value).claude?.[req.claudeModel];
    if (row === undefined) return err(`no price for ${req.claudeModel}`);
    model = { name: req.claudeModel, row };
  }
  if (req.codex) {
    const login = await codexLogin(req);
    if (!login.ok) return login;
  }
  return ok(
    new EvalGuard({
      clock: req.clock,
      start: req.start,
      budget: req.budget ?? DEFAULT_BUDGET_USD,
      model,
    }),
  );
}

/** `codex login status` with the trial environment: a ChatGPT login, or the reason. */
async function codexLogin(req: GuardRequest): Promise<Result<void, string>> {
  const refused = err("codex cost cannot be bounded: use a ChatGPT login");
  const res = await startCodex(
    {
      args: ["login", "status"],
      env: codexShape.env(req.env),
      purpose: "eval: codex login check",
      timeoutMs: PREFLIGHT_MS,
      maxOutputBytes: 64 * 1024,
    },
    { clock: req.clock, logger: new MemoryLogger(req.clock) },
    req.exec,
  );
  if (!res.ok || res.value.timedOut || res.value.exitCode !== 0) return refused;
  return `${res.value.stdout}\n${res.value.stderr}`.includes(CHATGPT_LOGIN)
    ? ok(undefined)
    : refused;
}

/**
 * Ends a paid run: the stop line on stdout when it stopped, and the cost line on stderr. Returns
 * whether the run passed: `passed`, the command's own verdict, and no stop. A run that stopped
 * on budget or time never passes, even when every trial it ran passed.
 */
export function finishGuard(
  guard: EvalGuard,
  out: (text: string) => void,
  errOut: (text: string) => void,
  passed: boolean,
): boolean {
  const stop = guard.stopRecord();
  if (stop !== null) out(`${JSON.stringify(stop)}\n`);
  errOut(guard.costLine());
  return passed && stop === null;
}
