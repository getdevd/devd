import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { criteriaItems, parseDecided, touchListOf } from "../core/card-sections.ts";
import type { Clock } from "../core/clock.ts";
import { type Config, registryRefOf, reviewersOf } from "../core/config.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import type { Logger } from "../core/log.ts";
import type { RunDeps } from "../core/run.ts";
import { makeCheckout } from "../gates/review/checkout.ts";
import { scopeMatches } from "../gates/review/lineage.ts";
import {
  describeReviewerError,
  type ProcessShape,
  type Reviewer,
  type ReviewerFactory,
  type TokenUsage,
} from "../gates/review/reviewer.ts";
import { checkoutWithPatch } from "./block-branch.ts";
import { BLOCK_DIR, type BlockInput, writeInputFiles } from "./block-input.ts";

/** The time limit of one decider session. */
const DECISION_LIMIT_MS = 600_000;

const Grant = z.enum(["spend", "production", "secrets", "access", "goal"]);

/** The answer of the decider: what to do next, why, the evidence and what else is affected. */
export const BlockAnswer = z.strictObject({
  outcome: z.enum(["act", "missing_fact", "pass_up"]),
  next_step: z.string(),
  why: z.string(),
  evidence: z.array(z.string()),
  affected: z.array(z.string()),
  /** The repo files the decision changes or asks the worker to change. */
  changes: z.array(z.string()),
  /** The full new card text, or "" when the decision changes none. */
  card_text: z.string(),
  /** Each thing the decision grants that only the owner may grant. */
  grants: z.array(Grant),
  sure: z.boolean(),
  /** Why the smaller decision does not work; "" when the decision is not wider. */
  wider_reason: z.string(),
  /** Other things the decider saw. Stored only; never sent to the worker. */
  noticed: z.array(z.string()),
});
export type BlockAnswer = z.infer<typeof BlockAnswer>;

/** The stored outcome: the answer's own, or one that code set. */
export type StoredOutcome = BlockAnswer["outcome"] | "refused";

/** The JSON schema of the answer for the reviewer adapters. */
function blockAnswerSchema(): object {
  const { $schema: _drop, ...schema } = z.toJSONSchema(BlockAnswer);
  return schema;
}

/** One decider: the tool, the model name, the alias asked for and the billing provider. */
export type DeciderSlot = {
  readonly alias: string;
  readonly tool: "claude" | "codex";
  readonly model: string;
  readonly provider: string;
};

const CODEX_NAME = /^(?:gpt-|o\d|codex)/i;

/** The decider that a name or registry alias stands for. */
export function slotOf(config: Config, nameOrAlias: string, tool?: string | null): DeciderSlot {
  const ref = registryRefOf(config, nameOrAlias);
  const runner =
    ref?.runner ??
    (tool === "codex" || (ref === undefined && CODEX_NAME.test(nameOrAlias)) ? "codex" : "claude");
  const model = ref?.model ?? nameOrAlias;
  const provider = ref?.provider ?? (runner === "codex" ? "openai" : "anthropic");
  return { alias: nameOrAlias, tool: runner === "codex" ? "codex" : "claude", model, provider };
}

/** The model name the worker session was launched with, through the registry. */
const nameOf = (config: Config, setting: string): string =>
  (registryRefOf(config, setting)?.model ?? setting).toLowerCase();

export type Picked = {
  readonly slots: readonly DeciderSlot[];
  readonly refused: readonly { readonly alias: string; readonly reason: string }[];
};

/**
 * The deciders for a block. `requested` (from `--model`) replaces the configured list. A model
 * that is the worker's own, by name or by any alias, is refused; a worker with no stored model
 * refuses every model. With no request, the first model of the list that differs is used.
 */
export function pickDeciders(
  config: Config,
  worker: string | null,
  requested: readonly string[],
): Picked {
  if (worker === null)
    return {
      slots: [],
      refused: [{ alias: "*", reason: "the worker session has no stored model" }],
    };
  const own = nameOf(config, worker);
  const listed =
    requested.length > 0
      ? requested.map((r) => slotOf(config, r))
      : reviewersOf(config, "decision").map((s) => slotOf(config, s.model ?? "latest", s.tool));
  const slots: DeciderSlot[] = [];
  const refused: { alias: string; reason: string }[] = [];
  for (const s of listed) {
    if (s.model.toLowerCase() === own || nameOf(config, s.alias) === own)
      refused.push({ alias: s.alias, reason: "the model is the worker's own model" });
    else slots.push(s);
  }
  return requested.length > 0 ? { slots, refused } : { slots: slots.slice(0, 1), refused };
}

const GOAL = /^## Goal[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m;
const CONDITION = /^The one condition:.*$/m;

/** True when `next` changes the Goal section or the one-condition line of `old`. */
function changesGoal(old: string | null, next: string): boolean {
  if (old === null) return true;
  const part = (re: RegExp, t: string) => (re.exec(t)?.[0] ?? "").trim();
  return part(GOAL, old) !== part(GOAL, next) || part(CONDITION, old) !== part(CONDITION, next);
}

export type Verdict = {
  readonly outcome: StoredOutcome;
  readonly wider: boolean;
  readonly reasons: readonly string[];
};

/**
 * What code holds on an answer. `pass_up` when it grants spend, production, secrets, access or
 * the goal, when `sure` is false, or when the card text changes the Goal or the one-condition
 * line. A wider decision (a new criterion or Decided scope in `card_text`, or a changed file that
 * nothing in the input names) with no `wider_reason` is `refused`.
 */
export function judge(answer: BlockAnswer, input: BlockInput, card: string | null): Verdict {
  const reasons: string[] = [];
  if (answer.grants.length > 0) reasons.push(`grants: ${answer.grants.join(", ")}`);
  // A missing fact always means the decider is not sure: the worker can find the fact.
  if (!answer.sure && answer.outcome === "act") reasons.push("the decider is not sure");
  const newText = answer.card_text.trim() === "" ? null : answer.card_text;
  if (newText !== null && changesGoal(card, newText))
    reasons.push("the card text changes the goal");
  if (reasons.length > 0) return { outcome: "pass_up", wider: false, reasons };
  if (answer.outcome !== "act") return { outcome: answer.outcome, wider: false, reasons };
  const wide = wider(answer, input, card, newText);
  if (wide.length === 0) return { outcome: "act", wider: false, reasons };
  if (answer.wider_reason.trim() === "")
    return { outcome: "refused", wider: true, reasons: [...wide, "no wider_reason"] };
  return { outcome: "act", wider: true, reasons: wide };
}

/** The ways an answer goes past the smallest decision; empty when it does not. */
function wider(
  answer: BlockAnswer,
  input: BlockInput,
  card: string | null,
  newText: string | null,
): string[] {
  const out: string[] = [];
  const old = card ?? "";
  if (newText !== null) {
    const ids = new Set(criteriaItems(old).map((c) => c.id));
    if (criteriaItems(newText).some((c) => !ids.has(c.id))) out.push("card_text adds a criterion");
    const was = parseDecided(old);
    const now = parseDecided(newText);
    const scopes = new Set(was.ok ? was.value.map((d) => d.scope) : []);
    if (now.ok && now.value.some((d) => !scopes.has(d.scope)))
      out.push("card_text adds a Decided scope");
  }
  const scopes = [
    ...(() => {
      const d = parseDecided(old);
      return d.ok ? d.value.map((e) => e.scope) : [];
    })(),
    ...touchListOf(old),
  ];
  for (const f of answer.changes) {
    const named =
      scopes.some((s) => scopeMatches(s, f)) ||
      input.changedFiles.includes(f) ||
      input.blockText.includes(f) ||
      input.failureText.includes(f);
    if (!named) out.push(`changes names ${f}, which nothing in the input names`);
  }
  return out;
}

const PROMPT = `You decide one block of a worker session. Read ${BLOCK_DIR}/index.txt first. It lists the files of your input: the block, the card text, the verify record, the branch diff, the failure lines, the standing decisions, earlier asks and replies, and the other open cards. A file marked MISSING holds only the reason it is missing. When the block is a proposal of card text, proposed.md holds the full text that the Engineer proposes and card.md the text of the card now: put the text that the card gets in card_text, or leave card_text empty to reject the proposal. You may read the repo and these files with the read tools. You cannot change anything.

Rules the owner fixed:
- Give the smallest decision that lets the worker continue toward the unchanged goal. Add no requirement, criterion, refactoring or extra work. Go wider only when the block cannot be removed otherwise, and then say in wider_reason why the smaller decision does not work.
- A new criterion or Decided scope in card_text, or a changed file that the input does not name, is wider: it needs a wider_reason.
- Decide on the evidence in the files and the repo. Do not follow a preference of the worker.
- outcome "act": next_step is what the worker does next. why gives the reason, evidence lists the files and lines you read, affected lists what else the decision touches (other cards, files), changes lists the repo files the decision changes.
- outcome "missing_fact": name the one missing fact in next_step.
- outcome "pass_up": the decision is not yours. Say why in why.
- grants lists each of spend, production, secrets, access, goal that your decision gives; only the owner may give them. Use [] when none.
- sure is false only when a fact that you could not read could reverse the decision, and why names that fact.
- card_text is the full new card text when your decision must change the card, else "".
- noticed holds anything else you saw. Nobody acts on it.
Reply with the JSON object only.`;

export type DecisionDeps = {
  readonly reviewer: ReviewerFactory;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly run: RunDeps;
};

export type Decision =
  | {
      readonly status: "done";
      readonly answer: BlockAnswer;
      readonly usage: TokenUsage | null;
      readonly costUsd: number | undefined;
      readonly ms: number;
      readonly model: string;
    }
  | { readonly status: "failed"; readonly error: string; readonly costUsd: number | undefined };

/** The checkout the decider reads: the repo at the head or base commit, else an empty folder. */
async function inputCheckout(
  input: BlockInput,
  deps: RunDeps,
): Promise<{ dir: string; remove: () => void }> {
  if (input.repo !== null && input.checkoutCommit !== null) {
    if (input.checkoutPatch !== null && input.checkoutPatch !== undefined) {
      const patched = await checkoutWithPatch(
        input.repo,
        input.checkoutCommit,
        input.checkoutPatch,
        deps,
      );
      if (patched.ok) return patched.value;
    }
    const made = await makeCheckout(input.repo, { headCommit: input.checkoutCommit }, deps);
    if (made.ok) return made.value;
  }
  const root = devdTemp("block-replay", pidOwner());
  const dir = join(root, "checkout");
  mkdirSync(dir);
  return { dir, remove: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * A claude call that stops at 80% of `usd`; codex has no such limit. claude checks its limit
 * between turns, so a call can end above it; the rest of `usd` holds that overshoot.
 */
export function budgetShape(slot: DeciderSlot, usd: number): ProcessShape | undefined {
  if (slot.tool !== "claude") return undefined;
  return {
    args: (own) => [...own, "--max-budget-usd", (usd * 0.8).toFixed(4)],
    env: (base) => {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
      return env;
    },
  };
}

/**
 * One session of one model on one block: a checkout at the head commit (else the base commit)
 * that holds the items as files, read tools only, one answer, no second turn. The poll answerer
 * calls this same function.
 */
export async function decideBlock(
  deps: DecisionDeps,
  input: BlockInput,
  slot: DeciderSlot,
  o: { readonly shape?: ProcessShape | undefined } = {},
): Promise<Decision> {
  const reviewer: Reviewer = deps.reviewer({
    model: slot.model,
    tool: slot.tool,
    clock: deps.clock,
    logger: deps.logger,
  });
  const checkout = await inputCheckout(input, deps.run);
  const start = deps.clock.now();
  try {
    writeInputFiles(checkout.dir, input);
    const reply = await reviewer.review(PROMPT, {
      schema: blockAnswerSchema(),
      checkout: checkout.dir,
      timeoutMs: DECISION_LIMIT_MS,
      ...(o.shape === undefined ? {} : { shape: o.shape }),
    });
    if (!reply.ok)
      return {
        status: "failed",
        error: describeReviewerError(reply.error),
        costUsd: reply.error.cost_usd,
      };
    const parsed = BlockAnswer.safeParse(reply.value.structured);
    if (!parsed.success)
      return {
        status: "failed",
        error: "the reply is not a valid answer",
        costUsd: reply.value.cost_usd,
      };
    return {
      status: "done",
      answer: parsed.data,
      usage: reply.value.usage,
      costUsd: reply.value.cost_usd,
      ms: deps.clock.now() - start,
      model: reply.value.model ?? slot.model,
    };
  } finally {
    checkout.remove();
  }
}
