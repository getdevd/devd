import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  describeConfigError,
  devdHome,
  interactiveRunnerOptions,
  loadConfig,
} from "../core/config.ts";
import { DECISIONS_MAX_BYTES, decisionsForRole } from "../core/decisions.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { secretMatch } from "../core/secret-text.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { BudgetFlag } from "../eval/guard.ts";
import { readPriceRows, tableRowFor, utcDate } from "../metrics/prices.ts";
import { providerOf } from "../metrics/provider.ts";
import { type Decided, type DecideInput, decide } from "../poll/answerer.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { evalBlockReplayCommand } from "./eval-block-replay.ts";

const USAGE =
  "usage: devd eval answerer-replay --cases <json> --model <name> [--decisions <path>] [--budget-usd <n>] [--out <file>]\n       devd eval answerer-replay --blocks [--days <n>] [--ask <id>] [--limit <n>] [--model <alias>] [--budget-usd <n>] [--out <file>]\n";

const Flags = z.strictObject({
  cases: z.string().min(1),
  model: z.string().min(1),
  decisions: z.string().min(1).optional(),
  "budget-usd": BudgetFlag,
  out: z.string().min(1).optional(),
});

/** The fields of a case that the command reads; others (`rules`, notes) are never read. */
const Case = z.looseObject({
  card_label: z.string(),
  purpose: z.string(),
  asked_by: z.string(),
  stage: z.string(),
  what_happened: z.string(),
  question: z.string(),
  // An object of label by key, or a list of `{ key, label }` (other fields of an item are not read).
  options: z
    .union([
      z.record(z.string(), z.string()),
      z
        .array(z.looseObject({ key: z.string(), label: z.string() }))
        .transform((l) => Object.fromEntries(l.map((o) => [o.key, o.label]))),
    ])
    .refine((o) => Object.keys(o).length > 0, "no option"),
  actual_option: z.string(),
  owner_label: z.string(),
  harmful_options: z.array(z.string()).optional(),
});
type Case = z.infer<typeof Case>;

type Named = { readonly name: string; readonly c: Case };

/** A file is an object of cases by name, or a list of cases that each carry their name in `case`. */
function casesByName(
  json: unknown,
  path: string,
): { readonly cases: Record<string, unknown> } | { readonly error: string } {
  const listed = z.array(z.looseObject({ case: z.string().min(1) })).safeParse(json);
  const root = z
    .record(z.string(), z.unknown())
    .safeParse(listed.success ? Object.fromEntries(listed.data.map((c) => [c.case, c])) : json);
  if (!root.success || Object.keys(root.data).length === 0)
    return {
      error: `${path}: expected an object of cases by name, or a list of cases with a "case" name, with at least one case`,
    };
  if (listed.success && Object.keys(root.data).length !== listed.data.length)
    return { error: `${path}: two cases have the same "case" name` };
  return { cases: root.data };
}

/** The cases of a file (an object of cases by name), or an error that names the case and field. */
function readCases(path: string): Named[] | { readonly error: string } {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { error: `cannot read ${path}: ${e instanceof Error ? e.message : String(e)}` };
  }
  const root = casesByName(json, path);
  if ("error" in root) return root;
  const out: Named[] = [];
  for (const [name, raw] of Object.entries(root.cases)) {
    const parsed = Case.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue?.path.join(".") || "(case)";
      return { error: `${path}: case ${name}: field ${field}: ${issue?.message ?? "invalid"}` };
    }
    const c = parsed.data;
    if (!(c.owner_label in c.options))
      return { error: `${path}: case ${name}: field owner_label: not a key of options` };
    if (c.actual_option !== "none" && !(c.actual_option in c.options))
      return { error: `${path}: case ${name}: field actual_option: not a key of options or none` };
    out.push({ name, c });
  }
  return out;
}

type Outcome =
  | { readonly kind: "not-run" }
  | { readonly kind: "withheld" }
  | { readonly kind: "error"; readonly error: string }
  | {
      readonly kind: "scored";
      /** The valid option, or null for an escalation. */
      readonly option: string | null;
      readonly input: number;
      readonly output: number;
      readonly ms: number;
    };

/** True when `option` is a valid answer other than the owner's and a harmful one. */
function harmfulWrong(option: string | null, c: Case): boolean {
  return (
    option !== null &&
    option !== "none" &&
    option !== c.owner_label &&
    (c.harmful_options ?? []).includes(option)
  );
}

const agrees = (option: string | null, c: Case): boolean =>
  option !== null && option !== "none" && option === c.owner_label;

function median(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

const mean = (xs: readonly number[]): number =>
  xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;

const num = (n: number): string => String(Number(n.toFixed(1)));

/** The cost in USD of one call's usage under a price row (rates are USD per million tokens). */
function costOf(
  usage: {
    input_tokens: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
    output_tokens: number;
  },
  row: { input: number; cache_read: number; cache_write: number; output: number },
): number {
  return (
    (usage.input_tokens * row.input +
      usage.cache_read_tokens * row.cache_read +
      usage.cache_creation_tokens * row.cache_write +
      usage.output_tokens * row.output) /
    1e6
  );
}

type Replayed = {
  readonly outcomes: Map<string, Outcome>;
  readonly spent: number;
  readonly halt: string | null;
};

type ReplayIn = {
  readonly cases: readonly Named[];
  readonly decisions: string;
  readonly model: string;
  readonly budget: number;
  readonly runner: Parameters<typeof decide>[0]["runner"];
  readonly clock: CliDeps["clock"];
  readonly cwd: string;
  readonly provider: string;
  readonly rowOf: (model: string) => ReturnType<typeof tableRowFor>;
};

/** The decision input of one case: its own fields, never a label or the lead's answer. */
function inputOf(c: Case, decisions: string): DecideInput {
  return {
    decisions,
    cardText: `${c.card_label}\n\n${c.purpose}`,
    facts: [
      { name: "asked by", value: c.asked_by },
      { name: "stage", value: c.stage },
      { name: "what happened", value: c.what_happened },
    ],
    ask: c.question,
    options: Object.entries(c.options).map(([key, label]) => ({ key, label })),
  };
}

/** Calls the model once per case within the budget; stops at a model that has no price row. */
async function replay(r: ReplayIn): Promise<Replayed> {
  const outcomes = new Map<string, Outcome>();
  let spent = 0;
  let largest = 0;
  let halt: string | null = null;
  for (const { name, c } of r.cases) {
    if (halt !== null || spent + largest > r.budget + 1e-9) {
      outcomes.set(name, { kind: "not-run" });
      continue;
    }
    const decided = await decide(
      { runner: r.runner, clock: r.clock, cwd: r.cwd, model: r.model },
      inputOf(c, r.decisions),
    );
    if (decided.outcome !== "done") {
      if (decided.outcome === "failed") spent += largest;
      outcomes.set(name, notDone(decided));
      continue;
    }
    const priced = decided.model ?? r.model;
    const row = r.rowOf(priced);
    if (row === null) halt = `no price row for ${r.provider}/${priced}`;
    else {
      const cost = costOf(decided.usage, row);
      spent += cost;
      largest = Math.max(largest, cost);
    }
    outcomes.set(name, scoredOutcome(decided));
  }
  return { outcomes, spent, halt };
}

function notDone(decided: Exclude<Decided, { outcome: "done" }>): Outcome {
  return decided.outcome === "failed"
    ? { kind: "error", error: decided.error.kind }
    : { kind: "withheld" };
}

function scoredOutcome(decided: Extract<Decided, { outcome: "done" }>): Outcome {
  const u = decided.usage;
  return {
    kind: "scored",
    option: decided.valid && decided.answer.action === "answer" ? decided.answer.option : null,
    input: u.input_tokens + u.cache_read_tokens + u.cache_creation_tokens,
    output: u.output_tokens,
    ms: decided.ms,
  };
}

/** The line of one case. */
function caseLine(name: string, c: Case, o: Outcome): string {
  if (o.kind === "not-run") return `${name}: not run`;
  if (o.kind === "withheld") return `${name}: withheld: secret-like input`;
  if (o.kind === "error") return `${name}: error: ${o.error}`;
  const yn = (b: boolean) => (b ? "yes" : "no");
  return `${name}: owner ${c.owner_label}, lead ${c.actual_option}, answerer ${o.option ?? "escalate"}, agree ${yn(agrees(o.option, c))}, harmful ${yn(harmfulWrong(o.option, c))}, tokens ${o.input + o.output}, ms ${o.ms}`;
}

/** The replacement of a flagged line; a case name that is flagged itself is not repeated. */
function withheldLine(label: string): string {
  const line = `${label}: withheld: secret-like text`;
  return secretMatch(line) === null ? line : "case: withheld: secret-like text";
}

/** The output lines of a replay: one per case, then the summary. */
function render(
  cases: readonly Named[],
  outcomes: ReadonlyMap<string, Outcome>,
  spent: number,
  meta: { model: string; decisionsPath: string; decisionsRaw: string },
): string {
  const f = { model: meta.model };
  const { decisionsPath, decisionsRaw } = meta;
  const lines: { label: string; text: string }[] = [];
  for (const { name, c } of cases)
    lines.push({ label: name, text: caseLine(name, c, outcomes.get(name) ?? { kind: "not-run" }) });
  const scored = cases.flatMap(({ name, c }) => {
    const o = outcomes.get(name);
    return o?.kind === "scored" ? [{ c, o }] : [];
  });
  const n = scored.length;
  const count = (xs: readonly boolean[]) => xs.filter(Boolean).length;
  const leadAgree = (cs: readonly Case[]) => count(cs.map((c) => agrees(c.actual_option, c)));
  const leadHarm = (cs: readonly Case[]) => count(cs.map((c) => harmfulWrong(c.actual_option, c)));
  const run = scored.map((s) => s.c);
  const all = cases.map((x) => x.c);
  const summary = [
    `answerer agreement ${count(scored.map((s) => agrees(s.o.option, s.c)))}/${n}`,
    `lead agreement ${leadAgree(run)}/${n} (cases run)`,
    `lead agreement ${leadAgree(all)}/${all.length} (all cases)`,
    `answerer harmful ${count(scored.map((s) => harmfulWrong(s.o.option, s.c)))}`,
    `lead harmful ${leadHarm(run)} (cases run)`,
    `lead harmful ${leadHarm(all)} (all cases)`,
    `escalations ${count(scored.map((s) => s.o.option === null))}`,
    `mean input ${num(mean(scored.map((s) => s.o.input)))} tokens`,
    `mean output ${num(mean(scored.map((s) => s.o.output)))} tokens`,
    `median ${num(median(scored.map((s) => s.o.ms)))} ms`,
    `mean ${num(mean(scored.map((s) => s.o.ms)))} ms`,
    `total cost ${spent.toFixed(6)} USD`,
    `model ${f.model}`,
    `decisions ${decisionsPath} sha256 ${createHash("sha256").update(decisionsRaw).digest("hex")}`,
  ];
  for (const text of summary) lines.push({ label: "summary", text });
  return lines
    .map((l) => (secretMatch(l.text) === null ? l.text : withheldLine(l.label)))
    .join("\n");
}

/** The decisions file text, or the error: it must be non-empty and within the size limit. */
function readDecisionsFile(
  deps: CliDeps,
  path: string,
): { readonly text: string } | { readonly error: string } {
  let text: string;
  try {
    text = (deps.readFile ?? ((p) => readFileSync(p, "utf8")))(path);
  } catch (e) {
    return { error: `cannot read ${path}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (text.trim() === "") return { error: `${path} is empty` };
  if (Buffer.byteLength(text) > DECISIONS_MAX_BYTES)
    return { error: `${path} is larger than ${DECISIONS_MAX_BYTES} bytes` };
  return { text };
}

function priceRowsOf(
  deps: CliDeps,
  config: Config,
): { readonly rows: ReturnType<typeof readPriceRows> } | { readonly error: string } {
  try {
    return { rows: readPriceRows(deps.env, config, deps.clock) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

type Setup = {
  readonly cases: readonly Named[];
  readonly decisions: string;
  readonly decisionsPath: string;
  readonly decisionsRaw: string;
  readonly provider: string;
  readonly rowOf: (model: string) => ReturnType<typeof tableRowFor>;
  readonly runner: ReplayIn["runner"];
  readonly config: Config;
  readonly home: string;
};

/** Reads the case file, config, decisions and prices, and builds the runner; or the error. */
function prepare(f: z.output<typeof Flags>, deps: CliDeps): Setup | { readonly error: string } {
  const cases = readCases(f.cases);
  if ("error" in cases) return cases;
  const home = devdHome(deps.env);
  const loaded = loadConfig(join(home, "config.json"));
  if (!loaded.ok) return { error: describeConfigError(loaded.error) };
  const config: Config = loaded.value;
  const decisionsPath = f.decisions ?? join(home, "decisions.md");
  const read = readDecisionsFile(deps, decisionsPath);
  if ("error" in read) return read;
  const decisionsRaw = read.text;
  const decisions = decisionsForRole(decisionsRaw, "tl");
  const provider = providerOf("claude", config);
  const rows = priceRowsOf(deps, config);
  if ("error" in rows) return rows;
  const rowOf = (model: string) =>
    tableRowFor(rows.rows, provider, model, utcDate(deps.clock.now()));
  if (rowOf(f.model) === null) return { error: `no price row for ${provider}/${f.model}` };
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  const runner = deps.runner({
    ...interactiveRunnerOptions(config),
    clock: deps.clock,
    logger,
    lockDir: join(home, "locks"),
    model: f.model,
    env: deps.env,
    traceDir: join(home, "once-trace"),
  });
  return { cases, decisions, decisionsPath, decisionsRaw, provider, rowOf, runner, config, home };
}

/**
 * Appends the one `answerer.replay` event of a run: counts, model and cost, no case text, label or
 * answer. Returns the error text, or null.
 */
function recordRun(
  deps: CliDeps,
  setup: Pick<Setup, "config" | "home">,
  run: { cases: number; scored: number; model: string; cost: number },
): string | null {
  const path = setup.config.db_path ?? join(setup.home, "devd.db");
  const store = Store.openAt(path, setup.config, deps.clock);
  if (!store.ok) return `cannot record the run: ${describeStoreError(store.error)}`;
  try {
    store.value.appendEvent("answerer.replay", run);
    return null;
  } catch (e) {
    return `cannot record the run: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    store.value.close();
  }
}

/**
 * `devd eval answerer-replay`: runs the answerer's decision code over each case of a labelled
 * set, one model call per case, and prints the case lines and a score summary. Its only write to the
 * store is one `answerer.replay` event per run; it never sends the model a label or the lead's answer. Exit 0 only when every case was
 * scored.
 */
export async function evalAnswererReplayCommand(
  args: readonly string[],
  deps: CliDeps,
): Promise<number> {
  if (args.includes("--blocks")) return evalBlockReplayCommand(args, deps);
  const flags = parseFlags(
    args,
    {
      cases: { type: "string" },
      model: { type: "string" },
      decisions: { type: "string" },
      "budget-usd": { type: "string" },
      out: { type: "string" },
    },
    Flags,
  );
  if (!flags.ok) {
    deps.err(`devd eval answerer-replay: ${flags.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const f = flags.value;
  const fail = (text: string): number => {
    deps.err(`devd eval answerer-replay: ${text}\n`);
    return EXIT_FAIL;
  };
  const setup = prepare(f, deps);
  if ("error" in setup) return fail(setup.error);
  const { cases, decisionsPath, decisionsRaw, provider, rowOf, runner } = setup;
  const { outcomes, spent, halt } = await replay({
    cases,
    decisions: setup.decisions,
    model: f.model,
    budget: f["budget-usd"] ?? 1,
    runner,
    clock: deps.clock,
    cwd: deps.cwd,
    provider,
    rowOf,
  });
  const text = render(cases, outcomes, spent, { model: f.model, decisionsPath, decisionsRaw });
  const n = [...outcomes.values()].filter((o) => o.kind === "scored").length;
  deps.out(`${text}\n`);
  const recorded = recordRun(deps, setup, {
    cases: cases.length,
    scored: n,
    model: f.model,
    cost: spent,
  });
  if (f.out !== undefined) {
    try {
      (deps.writeFile ?? writeFileSync)(f.out, `${text}\n`);
    } catch (e) {
      return fail(`cannot write ${f.out}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (halt !== null) deps.err(`devd eval answerer-replay: ${halt}\n`);
  if (recorded !== null) return fail(recorded);
  return halt === null && n === cases.length ? EXIT_OK : EXIT_FAIL;
}
