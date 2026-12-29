import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { type Config, describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { describeStoreError, type MessageRow, Store } from "../core/store.ts";
import { BudgetFlag } from "../eval/guard.ts";
import { describeReviewerError, type TokenUsage } from "../gates/review/reviewer.ts";
import { readPriceRows, tableRowFor, utcDate } from "../metrics/prices.ts";
import {
  budgetShape,
  type DeciderSlot,
  decideBlock,
  judge,
  pickDeciders,
  slotOf,
  type Verdict,
} from "../poll/block-decision.ts";
import { type BlockInput, blockAsks, collectBlockInput } from "../poll/block-input.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE =
  "usage: devd eval answerer-replay --blocks [--days <n>] [--ask <id>]... [--limit <n>] [--model <alias>]... [--budget-usd <n>] [--out <file>]\n";

const DAY_MS = 86_400_000;

const Flags = z.strictObject({
  blocks: z.literal(true),
  days: z.coerce.number().positive().default(7),
  ask: z.array(z.coerce.number().int().positive()).optional(),
  limit: z.coerce.number().int().positive().optional(),
  model: z.array(z.string().min(1)).optional(),
  "budget-usd": BudgetFlag,
  out: z.string().min(1).optional(),
});

const OPTIONS: ParseArgsOptionsConfig = {
  blocks: { type: "boolean" },
  days: { type: "string" },
  ask: { type: "string", multiple: true },
  limit: { type: "string" },
  model: { type: "string", multiple: true },
  "budget-usd": { type: "string" },
  out: { type: "string" },
};

type Same = "same" | "different" | "cannot-tell";
export type PriceRow = ReturnType<typeof readPriceRows>[number];

/** What one replayed decision leaves for the report. */
type Row = {
  readonly ask: number;
  readonly block: BlockInput;
  readonly leadAnswer: string | null;
  readonly model: string;
  readonly outcome: string;
  readonly text: string;
  readonly same: Same;
  readonly wider: boolean;
  readonly noticed: number;
  readonly cost: number;
  readonly ms: number;
};

const Comparison = z.strictObject({ verdict: z.enum(["same", "different", "cannot-tell"]) });

/** The JSON schema of the comparison without `$schema`, which the model tools refuse. */
const { $schema: _drop, ...COMPARISON_SCHEMA } = z.toJSONSchema(Comparison);

/** The cost of one call in USD: the tool's own figure, else the tokens at the row's prices. */
export function costOf(
  usage: TokenUsage | null,
  reported: number | undefined,
  row: PriceRow | null,
): number | null {
  if (reported !== undefined) return reported;
  if (usage === null || row === null) return null;
  return (
    (usage.input_tokens * row.input +
      usage.cache_read_tokens * row.cache_read +
      usage.cache_creation_tokens * row.cache_write +
      usage.output_tokens * row.output) /
    1e6
  );
}

export const tokensOf = (u: TokenUsage | null): { input: number; output: number } | null =>
  u === null
    ? null
    : {
        input: u.input_tokens + u.cache_read_tokens + u.cache_creation_tokens,
        output: u.output_tokens,
      };

/** Wraps `text` to `width` columns. */
function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    let rest = line;
    while (rest.length > width) {
      const cut = rest.lastIndexOf(" ", width);
      const at = cut > 0 ? cut : width;
      out.push(rest.slice(0, at));
      rest = rest.slice(at).trimStart();
    }
    out.push(rest);
  }
  return out;
}

/** Two texts as two columns. */
function sideBySide(left: string, right: string, width = 56): string {
  const a = wrap(left, width);
  const b = wrap(right, width);
  const lines: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    lines.push(`${(a[i] ?? "").padEnd(width)} | ${b[i] ?? ""}`);
  return lines.join("\n");
}

type Totals = {
  spent: number;
  halt: string | null;
  failed: number;
  rows: Row[];
  notes: string[];
};

type Run = {
  readonly deps: CliDeps;
  readonly config: Config;
  readonly store: Store;
  readonly budget: number;
  readonly rows: readonly PriceRow[];
  readonly date: string;
  readonly logger: JsonlFileLogger;
  readonly requested: readonly string[];
  readonly home: string;
};

const rowOf = (r: Run, slot: DeciderSlot): PriceRow | null =>
  tableRowFor(r.rows, slot.provider, slot.model, r.date);

/** The answer of the lead to the ask: the reply to it, or null. */
const leadOf = (store: Store, ask: MessageRow): string | null =>
  store.answerTo(ask.id)?.text ?? null;

/**
 * After the decision is stored: one call with no tools and the `answerer.model` says whether the
 * two answers are the same. The lead answer is read only here. The call stops at the budget left;
 * a cost that cannot be counted is a failure. The verdict and cost are stored as an event.
 */
async function compare(
  r: Run,
  t: Totals,
  ask: number,
  lead: string,
  decided: string,
): Promise<Same> {
  const model = r.config.answerer?.model;
  if (model === undefined) return "cannot-tell";
  const slot = slotOf(r.config, model);
  const row = rowOf(r, slot);
  const left = r.budget - t.spent;
  if (left <= 1e-9 || (slot.tool === "codex" && row === null)) return "cannot-tell";
  const { reviewer: factory } = r.deps;
  const reviewer = factory({
    model: slot.model,
    tool: slot.tool,
    clock: r.deps.clock,
    logger: r.logger,
  });
  const shape = budgetShape(slot, left);
  const reply = await reviewer.review(
    `Two answers to one block of a worker session. Say whether they tell the worker to do the same thing: "same" when they do, "different" when they do not, "cannot-tell" when you cannot say.\n\nAnswer A (the tech lead):\n${lead}\n\nAnswer B (the decider):\n${decided}\n\nReply with the JSON object only.`,
    {
      schema: COMPARISON_SCHEMA,
      timeoutMs: 120_000,
      ...(shape === undefined ? {} : { shape }),
    },
  );
  const cost = reply.ok
    ? costOf(reply.value.usage, reply.value.cost_usd, row)
    : (reply.error.cost_usd ?? null);
  if (!reply.ok)
    t.notes.push(`ask ${ask}: the comparison failed: ${describeReviewerError(reply.error)}`);
  if (cost === null) t.failed += 1;
  t.spent += cost ?? left;
  const parsed = reply.ok ? Comparison.safeParse(reply.value.structured) : null;
  const same: Same = parsed?.success ? parsed.data.verdict : "cannot-tell";
  if (parsed !== null && !parsed.success) t.failed += 1;
  r.store.appendEvent("block.comparison", {
    mode: "replay",
    ask,
    model: slot.model,
    verdict: same,
    cost_usd: cost ?? left,
  });
  return same;
}

/** The text of an answer for the report and for the comparison. */
const answerText = (a: { next_step: string; why: string; outcome: string }): string =>
  `${a.outcome}: ${a.next_step}\nwhy: ${a.why}`;

/** One block with one model: the session, the stored event, the comparison and the report row. */
async function replayOne(
  r: Run,
  t: Totals,
  ask: MessageRow,
  input: BlockInput,
  slot: DeciderSlot,
): Promise<void> {
  const row = rowOf(r, slot);
  const left = r.budget - t.spent;
  if (left <= 1e-9) {
    t.notes.push(`ask ${ask.id} ${slot.alias}: not run: the budget is spent`);
    return;
  }
  if (slot.tool === "codex" && row === null) {
    t.notes.push(
      `ask ${ask.id} ${slot.alias}: refused: no price row for ${slot.provider}/${slot.model}`,
    );
    return;
  }
  const decision = await decideBlock(
    {
      reviewer: r.deps.reviewer,
      clock: r.deps.clock,
      logger: r.logger,
      run: { clock: r.deps.clock, logger: r.logger },
    },
    input,
    slot,
    { shape: budgetShape(slot, left) },
  );
  if (decision.status === "failed") {
    t.failed += 1;
    t.spent += decision.costUsd ?? left;
    t.notes.push(`ask ${ask.id} ${slot.alias}: failed: ${decision.error}`);
    return;
  }
  const cost = costOf(decision.usage, decision.costUsd, row);
  if (cost === null) {
    t.failed += 1;
    t.spent += left;
    t.notes.push(`ask ${ask.id} ${slot.alias}: the cost cannot be counted`);
    return;
  }
  t.spent += cost;
  const a = decision.answer;
  const verdict: Verdict = judge(
    a,
    input,
    input.items.find((i) => i.key === "card" && i.status === "ok")?.text ?? null,
  );
  r.store.appendEvent("block.decision", {
    mode: "replay",
    ask: ask.id,
    card: input.card,
    model: decision.model,
    alias: slot.alias,
    outcome: verdict.outcome,
    reasons: [...verdict.reasons],
    wider: verdict.wider,
    answer: a,
    reason: a.why,
    evidence: [...a.evidence],
    input_hash: input.hash,
    input: input.text,
    preferred: [...input.preferred],
    tokens: tokensOf(decision.usage),
    cost_usd: cost,
    ms: decision.ms,
  });
  const lead = leadOf(r.store, ask);
  const same = lead === null ? "cannot-tell" : await compare(r, t, ask.id, lead, answerText(a));
  t.rows.push({
    ask: ask.id,
    block: input,
    leadAnswer: lead,
    model: decision.model,
    outcome: verdict.outcome,
    text: `${answerText(a)}\ncard_text: ${a.card_text.trim() === "" ? "none" : a.card_text}\nevidence: ${a.evidence.join("; ")}\naffected: ${a.affected.join("; ")}\nchanges: ${a.changes.join("; ")}\ngrants: ${a.grants.join(", ") || "none"}\nsure: ${a.sure}\nwider: ${verdict.wider ? `yes (${verdict.reasons.join("; ")}) ${a.wider_reason}` : "no"}\nnoticed: ${a.noticed.join("; ") || "none"}${verdict.reasons.length > 0 && !verdict.wider ? `\ncode: ${verdict.reasons.join("; ")}` : ""}`,
    same,
    cost,
    ms: decision.ms,
    wider: verdict.wider,
    noticed: a.noticed.length,
  });
}

/** The report: each block that is not `same` side by side, then the counts. */
function render(t: Totals, blocks: readonly BlockInput[]): string {
  const out: string[] = [];
  for (const row of t.rows) {
    out.push(
      `== ask ${row.ask} (${row.block.role}, card ${row.block.card ?? "none"}) model ${row.model}: ${row.same}; cost ${row.cost.toFixed(6)} USD; time ${row.ms} ms`,
      `input:\n${row.block.text}`,
      `block:\n${row.block.blockText}`,
      `preferred (cut, not sent): ${row.block.preferred.join(" || ") || "none"}`,
      `missing items: ${
        row.block.items
          .filter((i) => i.status === "missing")
          .map((i) => `${i.key} (${i.text})`)
          .join("; ") || "none"
      }`,
      sideBySide(`LEAD\n${row.leadAnswer ?? "(no reply)"}`, `DECIDER\n${row.text}`),
      "",
    );
  }
  const n = (f: (r: Row) => boolean) => t.rows.filter(f).length;
  out.push(
    ...t.notes,
    "Each decision is printed in full above with its input. A grant that the model does not declare cannot be found by code.",
    "The standing decisions are today's file, not the file of the time of the ask.",
    "A preference that a worker writes as a plain statement with no label stays in the block text.",
    `decisions ${t.rows.length}`,
    `same ${n((r) => r.same === "same")}`,
    `different ${n((r) => r.same === "different")}`,
    `cannot-tell ${n((r) => r.same === "cannot-tell")}`,
    `pass_up ${n((r) => r.outcome === "pass_up")}`,
    `missing_fact ${n((r) => r.outcome === "missing_fact")}`,
    `wider ${n((r) => r.wider)}`,
    `refused ${n((r) => r.outcome === "refused")}`,
    `noticed ${t.rows.reduce((s, r) => s + r.noticed, 0)}`,
    `blocks with no branch diff ${blocks.filter((b) => b.noDiff).length}`,
    `failed ${t.failed}`,
    `total cost ${t.spent.toFixed(6)} USD`,
  );
  return out.join("\n");
}

export type Opened = { readonly store: Store; readonly config: Config; readonly home: string };

export function open(deps: CliDeps): Opened | { readonly error: string } {
  const home = devdHome(deps.env);
  const loaded = loadConfig(join(home, "config.json"));
  if (!loaded.ok) return { error: describeConfigError(loaded.error) };
  const config = loaded.value;
  const store = Store.openAt(config.db_path ?? join(home, "devd.db"), config, deps.clock);
  if (!store.ok) return { error: describeStoreError(store.error) };
  return { store: store.value, config, home };
}

export function readDecisions(home: string): string | null {
  try {
    return readFileSync(join(home, "decisions.md"), "utf8");
  } catch {
    return null;
  }
}

/** Replays the blocks one at a time, each with each decider the block allows. */
async function replayAll(
  r: Run,
  asks: readonly MessageRow[],
): Promise<{ t: Totals; blocks: BlockInput[] }> {
  const t: Totals = { spent: 0, halt: null, failed: 0, rows: [], notes: [] };
  const blocks: BlockInput[] = [];
  const projects = Object.fromEntries(
    Object.entries(r.config.projects ?? {}).map(([k, v]) => [k, { repo: v.repo }]),
  );
  for (const ask of asks) {
    const input = await collectBlockInput(
      {
        store: r.store,
        projects,
        decisions: readDecisions(r.home),
        run: { clock: r.deps.clock, logger: r.logger },
      },
      ask,
    );
    if ("skip" in input) {
      t.notes.push(`ask ${ask.id}: skipped: ${input.skip}`);
      continue;
    }
    blocks.push(input);
    const picked = pickDeciders(r.config, input.workerModel, r.requested);
    for (const x of picked.refused) t.notes.push(`ask ${ask.id} ${x.alias}: refused: ${x.reason}`);
    for (const slot of picked.slots) await replayOne(r, t, ask, input, slot);
  }
  return { t, blocks };
}

/**
 * `devd eval answerer-replay --blocks`: replays past blocks against fresh decider sessions of a
 * model that is not the worker's, and prints where each decision differs from the lead's reply.
 * Nothing acts on a decision: its only writes are `block.decision` events with `mode: replay`.
 */
export async function evalBlockReplayCommand(
  args: readonly string[],
  deps: CliDeps,
): Promise<number> {
  const flags = parseFlags(args, OPTIONS, Flags);
  if (!flags.ok) {
    deps.err(`devd eval answerer-replay: ${flags.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const f = flags.value;
  const opened = open(deps);
  if ("error" in opened) {
    deps.err(`devd eval answerer-replay: ${opened.error}\n`);
    return EXIT_FAIL;
  }
  const { store, config, home } = opened;
  try {
    const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
    const now = deps.clock.now();
    const run: Run = {
      deps,
      config,
      store,
      budget: f["budget-usd"] ?? 1,
      rows: readPriceRows(deps.env, config, deps.clock),
      date: utcDate(now),
      logger,
      requested: f.model ?? [],
      home,
    };
    const asks = blockAsks(store, {
      since: now - f.days * DAY_MS,
      ...(f.ask === undefined ? {} : { ids: f.ask }),
      ...(f.limit === undefined ? {} : { limit: f.limit }),
    });
    const { t, blocks } = await replayAll(run, asks);
    const text = render(t, blocks);
    deps.out(`${text}\n`);
    if (f.out !== undefined) (deps.writeFile ?? writeFileSync)(f.out, `${text}\n`);
    return t.failed === 0 ? EXIT_OK : EXIT_FAIL;
  } catch (e) {
    deps.err(`devd eval answerer-replay: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_FAIL;
  } finally {
    store.close();
  }
}
