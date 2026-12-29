import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import type { Config } from "../core/config.ts";
import { trackerIdOf } from "../core/ids.ts";
import { JsonlFileLogger, type Logger } from "../core/log.ts";
import type { MessageRow, Store } from "../core/store.ts";
import type { ReviewerFactory } from "../gates/review/reviewer.ts";
import { readPriceRows, tableRowFor, utcDate } from "../metrics/prices.ts";
import { readWorkerBranch, readWorkerVerifyOutput } from "../poll/block-branch.ts";
import {
  type BlockAnswer,
  budgetShape,
  decideBlock,
  judge,
  pickDeciders,
  type Verdict,
} from "../poll/block-decision.ts";
import { collectBlockInput, type ProposalInput } from "../poll/block-input.ts";
import type { Transport } from "../remote/transport.ts";
import { hashOf } from "../tick/card-rev.ts";
import {
  asBlock,
  closeProposal,
  getProposal,
  lineDiff,
  type Proposal,
  type ProposalEnd,
  proposalOfAsk,
  recordProposal,
} from "../tick/proposal.ts";
import { openTlConnection, showCardBody } from "../trackers/cards.ts";
import { parseCommand } from "./args.ts";
import { landProposal, type SpecReview, verdictRoute } from "./card-proposal.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { costOf, open, type PriceRow, readDecisions, tokensOf } from "./eval-block-replay.ts";
import { reviewSpecCommand } from "./review-spec.ts";
import { cliTransport } from "./spawn.ts";

const USAGE = `usage: devd block-decider run --ask <id> [--budget-usd <n>] [<dir>]

run     Internal. Decides the block <id> with one decider session, stores the decision and gives it
        to the worker. A decision that the code does not settle goes to the tech lead. Started by a tick.
`;

/** The sender of an answer that the decider gives to a worker. */
export const DECIDER = "decider";

/** What one decision needs; a test gives stand-ins for the model, the transport and the spec review. */
export type DeciderRun = {
  readonly store: Store;
  readonly config: Config;
  readonly home: string;
  readonly reviewer: ReviewerFactory;
  readonly transport: Transport;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly rows: PriceRow[];
  readonly decisions: string | null;
  /** The shell of the card commands (the tracker, the environment) and the spec review. */
  readonly card: { readonly shell: CliDeps; readonly review: SpecReview };
};

/** Where a decision went. */
type Routed = "answered" | "card" | "lead" | "chief-of-staff" | "answered-elsewhere";

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]`;

/** The decision as the tech lead or the chief of staff reads it. `noticed` is left out. */
function decisionText(a: BlockAnswer, v: Verdict): string {
  const lines = [
    `outcome: ${v.outcome}`,
    `next step: ${a.next_step}`,
    `why: ${a.why}`,
    `evidence: ${a.evidence.join(", ") || "none"}`,
  ];
  if (a.grants.length > 0) lines.push(`grants: ${a.grants.join(", ")}`);
  if (v.reasons.length > 0) lines.push(`held by code: ${v.reasons.join("; ")}`);
  return lines.join("\n");
}

/** A note to the tech lead or the chief of staff; the ask itself stays as it is. */
function note(d: DeciderRun, ask: MessageRow, to: string, text: string): void {
  d.store.addDevdMessage({
    kind: "block-decision",
    type: "message",
    from: "devd",
    to,
    ...(ask.card_id === undefined || ask.card_id === null ? {} : { card_id: ask.card_id }),
    text: `${text}\n\nThis is about your open ask ${ask.id}.`,
  });
}

/** Gives `text` to the worker as the answer to its ask, unless the ask has an answer already. */
function answer(d: DeciderRun, ask: MessageRow, text: string): Routed {
  if (d.store.answerTo(ask.id) !== null) return "answered-elsewhere";
  const stored = d.store.answerMessage(ask.id, DECIDER, text);
  return stored.ok ? "answered" : "answered-elsewhere";
}

/** What the worker reads for an act decision. */
const stepText = (a: BlockAnswer): string => `${a.next_step}\n\nWhy: ${a.why}`;

/** What the worker reads for a missing fact. */
const factText = (a: BlockAnswer): string =>
  `The decider needs one fact before it can decide: ${a.next_step}\n\nWhy: ${a.why}\n\nAsk again with that fact in your question.`;

/**
 * Closes the open proposal `p` with `status` and sends the Engineer `text` as a new message. When
 * the Engineer waits on an unanswered ask, the message is the answer to it; else it is sent alone.
 */
function endProposal(
  d: DeciderRun,
  p: Proposal,
  status: Exclude<ProposalEnd, "stale">,
  text: string,
): Routed {
  if (!closeProposal(d.store, p.id, status, DECIDER)) return "answered-elsewhere";
  const head = {
    accepted: "",
    rejected: `Proposal ${p.id} for ${p.card} was rejected; the card text stays.\n\n`,
    "spec-failed": `Proposal ${p.id} for ${p.card} failed the spec review; the old text stays.\n\n`,
  }[status];
  const route = verdictRoute(d.store, p);
  d.store.addDevdMessage({
    kind: status === "accepted" ? "card-proposal-accepted" : "card-proposal-rejected",
    type: "message",
    // A reply is a message of the conversation of its ask: the lead's name is on it.
    from: route.reply_to === undefined ? DECIDER : `tl:${p.project}`,
    ...route,
    card_id: p.card,
    text: `${head}${text}`,
  });
  return "answered";
}

/** Gives the end of a decision to the worker: the answer to its ask, or the end of its proposal. */
function give(
  d: DeciderRun,
  ask: MessageRow,
  origin: Proposal | null,
  status: Exclude<ProposalEnd, "stale">,
  text: string,
): Routed {
  return origin === null ? answer(d, ask, text) : endProposal(d, origin, status, text);
}

/**
 * An act decision with a card text: a proposal that code reviews, as `devd card accept` does. The
 * card changes only on a PASS. Else the card stays and the ask goes to the tech lead with the
 * decision and what went wrong.
 */
async function routeCard(
  d: DeciderRun,
  ask: MessageRow,
  project: string,
  a: BlockAnswer,
  v: Verdict,
  seen: string | null,
  origin: Proposal | null,
): Promise<Routed> {
  const lead = `tl:${project}`;
  const card = ask.card_id ?? null;
  const toLead = (why: string): Routed => {
    note(
      d,
      ask,
      lead,
      `The decider changed no card text. ${why}\n\nThe decision:\n${decisionText(a, v)}`,
    );
    return "lead";
  };
  if (card === null) return toLead("The ask names no card.");
  const connection = openTlConnection(
    d.config,
    project,
    d.card.shell.env,
    d.home,
    d.card.shell.tracker,
  );
  if (!connection.ok) return toLead("The tracker connection of the card is not available.");
  const cache = { store: d.store, clock: d.clock };
  const current = await showCardBody(cache, connection.value, trackerIdOf(card));
  if (!current.ok) return toLead("The card text cannot be read.");
  const { title, description } = current.value;
  // The card is the text the decider read, or its edit would be overwritten.
  if (seen === null || hashOf(title, description) !== seen)
    return toLead(
      "The card text changed while the decider ran (a concurrent edit); it is left as it is.",
    );
  if (description === a.card_text) return give(d, ask, origin, "rejected", stepText(a));
  const { id: proposal } = recordProposal(
    d.store,
    {
      card,
      project,
      by: ask.from_addr,
      reason: a.why,
      title,
      body: a.card_text,
      baseHash: hashOf(title, description),
      diff: lineDiff(description, a.card_text),
    },
    { notify: false },
  );
  const stored = getProposal(d.store, proposal);
  if (stored === null) return toLead("The proposal was not stored.");
  const landed = await landProposal(
    cache,
    connection.value,
    d.config,
    d.home,
    { deps: d.card.shell, review: d.card.review },
    stored,
    { by: DECIDER, actor: { actor: DECIDER, session: null }, command: "block decider" },
  );
  if (landed.status === "accepted") {
    const diff = lineDiff(description, a.card_text);
    const text = `The criteria changed; continue on the new card text.\n\nDiff:\n${diff}\n\n${stepText(a)}`;
    return give(d, ask, origin, "accepted", text);
  }
  if (origin !== null && landed.status === "spec-failed")
    return endProposal(d, origin, "spec-failed", clip(landed.review, 3000));
  // Every end but an accepted text leaves the proposal closed.
  closeProposal(
    d.store,
    proposal,
    landed.status === "spec-failed" ? "spec-failed" : "stale",
    DECIDER,
  );
  const why =
    landed.status === "spec-failed"
      ? `The spec review of the new card text failed; the old text stays.\n\n${clip(landed.review, 3000)}`
      : landed.result.ok
        ? "The card text could not be changed."
        : `The card text did not change: ${JSON.stringify(landed.result.error)}`;
  return toLead(why);
}

/** Routes one stored decision; returns where it went. */
async function route(
  d: DeciderRun,
  ask: MessageRow,
  project: string,
  a: BlockAnswer,
  v: Verdict,
  seen: string | null,
): Promise<Routed> {
  const lead = `tl:${project}`;
  if (a.grants.length > 0) {
    note(
      d,
      ask,
      "em",
      `A decider decision gives something only the owner may give (${a.grants.join(", ")}). Answer the open ask ${ask.id} of the worker when the owner has decided.\n\n${decisionText(a, v)}`,
    );
    // The ask is the chief of staff's now: acked at the tech lead, it stays without an answer, so the worker still waits.
    d.store.ackMessages([ask.id], [ask.to_addr]);
    return "chief-of-staff";
  }
  if (v.outcome === "pass_up" || v.outcome === "refused") {
    note(d, ask, lead, `The decider did not settle the block.\n\n${decisionText(a, v)}`);
    return "lead";
  }
  // An open proposal ends by its own state, whether or not its ask has an answer in words.
  const origin = proposalOfAsk(d.store, ask);
  if (origin !== null && origin.status !== "open") return "answered-elsewhere";
  if (v.outcome === "missing_fact") return give(d, ask, origin, "rejected", factText(a));
  if (a.card_text.trim() !== "") return routeCard(d, ask, project, a, v, seen, origin);
  return give(d, ask, origin, "rejected", stepText(a));
}

/** The card text now, before the decider reads it; null when it cannot be read. */
async function readCard(
  d: DeciderRun,
  ask: MessageRow,
  project: string,
): Promise<{ readonly title: string; readonly description: string } | null> {
  if (ask.card_id === undefined || ask.card_id === null) return null;
  const connection = openTlConnection(
    d.config,
    project,
    d.card.shell.env,
    d.home,
    d.card.shell.tracker,
  );
  if (!connection.ok) return null;
  const current = await showCardBody(
    { store: d.store, clock: d.clock },
    connection.value,
    trackerIdOf(ask.card_id),
  );
  return current.ok ? current.value : null;
}

/** True for a `card-proposal` ask whose proposal is unknown or no longer open. */
const isClosedProposal = (ask: MessageRow, p: Proposal | null): boolean =>
  ask.message_kind === "card-proposal" && p?.status !== "open";

const proposalInput = (p: Proposal, current: string | undefined): ProposalInput => ({
  body: p.body,
  current: current ?? null,
});

/**
 * One decision of the block `askId`: reads the branch from the worker worktree, runs one decider
 * session within `budget` USD, stores one `block.decision` event and gives the decision to the
 * worker or to the tech lead. It ends with one `block.decider` event, `done` or `failed`.
 */
export async function runBlockDecision(
  d: DeciderRun,
  askId: number,
  budget: number,
): Promise<"done" | "failed"> {
  const fail = (reason: string, cost: number, refused = false): "failed" => {
    d.store.appendEvent("block.decider", {
      ask: askId,
      state: "failed",
      reason,
      cost_usd: cost,
      limit_usd: budget,
      refused,
    });
    // The ask stays with the tech lead, as it was before the decider.
    return "failed";
  };
  const stored = d.store.getMessage(askId);
  if (stored === null) return fail("the ask is not in the store", 0);
  const ask = asBlock(d.store, stored);
  const session = d.store.getSession(ask.from_addr);
  const project = ask.to_addr.slice("tl:".length);
  const repo = d.config.projects?.[project]?.repo;
  if (session === null || repo === undefined)
    return fail("the sender or the project of the ask is not known", 0);
  const card = await readCard(d, ask, project);
  const seen = card === null ? null : hashOf(card.title, card.description);
  const proposal = proposalOfAsk(d.store, ask);
  if (isClosedProposal(ask, proposal)) return fail("the proposal of the ask is not open", 0);
  const proposed = proposal === null ? undefined : proposalInput(proposal, card?.description);
  const worker = await readWorkerBranch(
    { transport: d.transport, clock: d.clock },
    { machine: session.machine, cwd: session.cwd },
  );
  const verifyOutput = await readWorkerVerifyOutput(
    { transport: d.transport, clock: d.clock },
    { machine: session.machine, card: ask.card_id ?? session.card_id ?? "", at: ask.created_at },
  );
  const input = await collectBlockInput(
    {
      store: d.store,
      projects: { [project]: { repo } },
      decisions: d.decisions,
      run: { clock: d.clock, logger: d.logger },
    },
    ask,
    worker,
    verifyOutput,
    proposed,
  );
  if ("skip" in input) return fail(input.skip, 0);
  const picked = pickDeciders(d.config, input.workerModel, []);
  const slot = picked.slots[0];
  if (slot === undefined)
    return fail(picked.refused.map((r) => `${r.alias}: ${r.reason}`).join("; "), 0, true);
  const row = tableRowFor(d.rows, slot.provider, slot.model, utcDate(d.clock.now()));
  if (slot.tool === "codex" && row === null)
    return fail(`no price row for ${slot.provider}/${slot.model}`, 0, true);
  const decision = await decideBlock(
    {
      reviewer: d.reviewer,
      clock: d.clock,
      logger: d.logger,
      run: { clock: d.clock, logger: d.logger },
    },
    input,
    slot,
    { shape: budgetShape(slot, budget) },
  );
  if (decision.status === "failed") return fail(decision.error, decision.costUsd ?? budget);
  // A cost that cannot be counted counts as the whole limit.
  const cost = costOf(decision.usage, decision.costUsd, row);
  if (cost === null) return fail("the cost cannot be counted", budget);
  const a = decision.answer;
  const verdict = judge(
    a,
    input,
    input.items.find((i) => i.key === "card" && i.status === "ok")?.text ?? null,
  );
  d.store.appendEvent("block.decision", {
    mode: "decider",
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
    no_diff: input.noDiff,
    limit_usd: budget,
    tokens: tokensOf(decision.usage),
    cost_usd: cost,
    ms: decision.ms,
  });
  const routed = await route(d, ask, project, a, verdict, seen);
  d.store.appendEvent("block.decider", {
    ask: ask.id,
    card: input.card,
    state: "done",
    routed,
    acted: routed === "answered",
  });
  return "done";
}

const RunFlags = z.strictObject({
  ask: z.coerce.number().int().positive(),
  "budget-usd": z.coerce.number().positive().default(1.5),
});

async function runCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    { ask: { type: "string" }, "budget-usd": { type: "string" } },
    RunFlags,
    z.tuple([]).rest(z.string()),
  );
  if (!parsed.ok) {
    deps.err(`devd block-decider: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const opened = open(deps);
  if ("error" in opened) {
    deps.err(`devd block-decider: ${opened.error}\n`);
    return EXIT_FAIL;
  }
  const { store, config, home } = opened;
  try {
    const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
    const result = await runBlockDecision(
      {
        store,
        config,
        home,
        reviewer: deps.reviewer,
        transport: cliTransport({ logger, home, deps }),
        clock: deps.clock,
        logger,
        rows: readPriceRows(deps.env, config, deps.clock),
        decisions: readDecisions(home),
        card: {
          shell: deps,
          review: (review, cfg, h, shell, onStoredVerdict) =>
            reviewSpecCommand(review, cfg, h, shell, undefined, onStoredVerdict),
        },
      },
      parsed.value.flags.ask,
      parsed.value.flags["budget-usd"],
    );
    return result === "done" ? EXIT_OK : EXIT_FAIL;
  } catch (e) {
    deps.err(`devd block-decider: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_FAIL;
  } finally {
    store.close();
  }
}

/** `devd block-decider run`. */
export function blockDeciderCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "run") return runCommand(rest, deps);
  deps.err(`devd block-decider: unknown subcommand\n${USAGE}`);
  return Promise.resolve(EXIT_USAGE);
}
