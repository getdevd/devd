import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import type { Config } from "../core/config.ts";
import { devdHome, emTimezone, fixProjectOf, loadConfig } from "../core/config.ts";
import { costText } from "../core/gap.ts";
import { trackerId } from "../core/ids.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { describeStoreError, type GapRow, Store } from "../core/store.ts";
import { fallbackReviewer } from "../gates/review/fallback.ts";
import { describeReviewerError, isRateLimited } from "../gates/review/reviewer.ts";
import { buildTop, displayTop, readTopInput } from "../metrics/top.ts";
import {
  type Alive,
  attachChild,
  claimPeriod,
  finishPeriod,
  ownedWrite,
  pendingPeriods,
  processAlive,
  releaseClaim,
  Superseded,
  selfProc,
} from "../poll/retro-solve-claim.ts";
import { SOLVE_PERIOD_ENV, SOLVE_TOKEN_ENV } from "../poll/retro-solve-start.ts";
import {
  cardProject,
  describeCardError,
  newCardTarget,
  openConnection,
  teamAndParent,
} from "../trackers/cards.ts";
import type { TrackerFactory } from "../trackers/tracker.ts";
import { parseCommand } from "./args.ts";
import { createMilestone } from "./card.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { reviewSettingsOf, reviewSlotsOf } from "./ledger-of.ts";
import { measureGate } from "./retro-solve-gate.ts";

/** The typed result of a solver: the root-cause condition and one change that removes it. */
export const SolverResult = z.strictObject({
  condition: z.string().trim().min(1),
  change: z.string().trim().min(1),
  /**
   * Lines `<shape id>: <what is wrong in that record>`, needed when the change edits a measure.
   * An empty string means no fault line; strict reply schemas need the name in `required`.
   */
  measuring_fault: z.string().optional(),
});
type SolverResult = z.infer<typeof SolverResult>;

/** The cards the loop files in one local day. */
const CARDS_PER_DAY = 1;
/** The failed model calls a finding may have before it counts as not accepted. */
const MODEL_TRIES = 3;
/** The solver calls a finding may have: the first, and one more after a review FAIL. */
const ROUNDS = 2;
const DAY_MS = 86_400_000;
/** A solver or reviewer reply that spends more output tokens than this is refused. */
const MAX_OUTPUT_TOKENS = 16_000;
/** The longest model call, in ms. */
const CALL_MS = 300_000;
const PROMPT_CHARS = 60_000;

type SolveInput = {
  readonly finding: { readonly name: string; readonly cause: string; readonly fix: string };
  readonly cost: Readonly<Record<string, number>>;
  readonly metrics: string;
  /** The text of the review that failed the earlier result; set on the second round only. */
  readonly review?: string;
};
type ReviewInput = SolveInput & { readonly result: SolverResult };

type Answer<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly final?: true;
      /** The call met a usage limit: a wait, not a failed try. */
      readonly limited?: true;
    };

/** The model calls and the tracker of one run; the real command builds them, a test fakes them. */
export type SolveSeams = {
  readonly store: Store;
  readonly config: Config;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clock: Clock;
  readonly tracker: TrackerFactory;
  /** One solver call: the raw typed reply, not yet validated. */
  readonly solve: (input: SolveInput) => Promise<Answer<unknown>>;
  /** One reviewer call: the verdict and its findings. */
  readonly review: (
    input: ReviewInput,
  ) => Promise<Answer<{ readonly verdict: "PASS" | "FAIL"; readonly findings: string }>>;
  /** The measures the solver reads, as text. */
  readonly metrics: () => string;
  readonly warn: (line: string) => void;
};

/** The local date of `at` in the owner's time zone. */
function localDay(config: Config, at: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: emTimezone(config),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(at));
}

/** The size of a finding's cost, so that costs in different units can be compared. */
const FINDING_UNIT_MIN: Readonly<Record<string, number>> = {
  idle_slot_hours: 4,
  gate_hours: 5,
  session_minutes: 120,
  tokens: 5_000_000,
  messages: 20,
  rows: 50,
};
const weightOf = (cost: Readonly<Record<string, number>>): number =>
  Math.max(0, ...Object.entries(cost).map(([u, n]) => n / (FINDING_UNIT_MIN[u] ?? 1)));

const costKey = (period: string, finding: number): string => `retro-solve:${period}:${finding}`;

/** The text the filed card holds: the cause, the change, the measured loss and the check. */
function cardText(g: GapRow, r: SolverResult, key: string): { title: string; body: string } {
  const finding = g.finding;
  const title = `${r.change.replace(/\s+/g, " ").slice(0, 100)} [retro ${g.resource}]`;
  const body = [
    "## Goal",
    "",
    `Remove the cause of the retro finding ${g.resource}.`,
    "",
    `Cause: ${finding?.cause ?? ""}`,
    "",
    `Root-cause condition: ${r.condition}`,
    "",
    `Change: ${r.change}`,
    "",
    `Loss in 7 days before the fix: ${costText(finding?.cost ?? {})}.`,
    "The fix works when each unit of that loss is at or below half in the 7 days after the fix lands. devd checks this.",
    "",
    `Filing key: ${key}`,
  ].join("\n");
  return { title, body };
}

type Filing = { readonly key: string; readonly period: string; readonly finding: number };

/** The filings that are reserved and neither created nor released. */
function openFilings(store: Store): Filing[] {
  return store
    .eventsOfKind("retro.solve-filing")
    .filter(
      (e) =>
        !store.eventExists("retro.solve-created", { key: String(e.data.key) }) &&
        !store.eventExists("retro.solve-released", { key: String(e.data.key) }),
    )
    .map((e) => ({
      key: String(e.data.key),
      period: String(e.data.period),
      finding: Number(e.data.finding),
    }));
}

type Outcome =
  | { readonly state: "done"; readonly how: string }
  | { readonly state: "blocked"; readonly why: string };

type Ctx = { readonly s: SolveSeams; readonly period: string; readonly token: string };

/** Stores one fact of the run as the owner of the claim; a superseded owner stores nothing. */
const save = (c: Ctx, kind: string, data: Record<string, z.core.util.JSONType>): void =>
  ownedWrite(c.s.store, c.period, c.token, () => {
    c.s.store.appendEvent(kind, { period: c.period, ...data });
  });

/** The fields of a saved solver result: the typed result, or the text that refuses the reply. */
function resultFields(got: Answer<unknown>): Record<string, z.core.util.JSONType> {
  if (!got.ok) return { ok: false, refused: got.reason };
  const parsed = SolverResult.safeParse(got.value);
  if (parsed.success) return { ok: true, result: z.json().parse(parsed.data) };
  const why = parsed.error.issues
    .map((i) => `${i.path.join(".") || "result"}: ${i.message}`)
    .join("; ");
  return { ok: false, refused: `the solver result was refused: ${why}` };
}

/** The saved result of a round, or the result of one solver call, saved before it is used. */
async function solved(c: Ctx, g: GapRow, round: number, input: SolveInput) {
  const match = { period: c.period, finding: g.id, round };
  const earlier = c.s.store.eventWhere("retro.solve-result", match, "newest");
  if (earlier !== null) return earlier;
  const got = await c.s.solve(input);
  if (!got.ok && got.final !== true) {
    if (got.limited !== true) save(c, "retro.solve-error", { finding: g.id, why: got.reason });
    return null;
  }
  save(c, "retro.solve-result", { finding: g.id, round, ...resultFields(got) });
  return c.s.store.eventWhere("retro.solve-result", match, "newest");
}

/** One review of a saved result: the verdict and its text, or null when a model call failed. */
async function reviewed(
  c: Ctx,
  g: GapRow,
  round: number,
  input: SolveInput,
  result: SolverResult,
): Promise<{ verdict: "PASS" | "FAIL"; findings: string } | null> {
  const { store } = c.s;
  const match = { period: c.period, finding: g.id, round };
  const earlier = store.eventWhere("retro.solve-review", match, "newest");
  if (earlier !== null)
    return {
      verdict: earlier.data.verdict === "PASS" ? "PASS" : "FAIL",
      findings: String(earlier.data.findings ?? ""),
    };
  const finding = g.finding;
  const refusal = finding === null ? null : measureGate(finding, result);
  if (refusal !== null) {
    save(c, "retro.solve-review", {
      finding: g.id,
      round,
      verdict: "FAIL",
      gate: "measure-change",
      findings: refusal,
    });
    return { verdict: "FAIL", findings: refusal };
  }
  const got = await c.s.review({ ...input, result });
  if (!got.ok && got.final === true) {
    save(c, "retro.solve-review", { finding: g.id, round, verdict: "FAIL", findings: got.reason });
    return { verdict: "FAIL", findings: got.reason };
  }
  if (!got.ok) {
    if (got.limited === true) return null;
    c.s.warn(`retro solve: review of ${g.resource} failed: ${got.reason}`);
    save(c, "retro.solve-error", { finding: g.id, why: got.reason });
    return null;
  }
  save(c, "retro.solve-review", {
    finding: g.id,
    round,
    verdict: got.value.verdict,
    findings: got.value.findings,
  });
  return got.value;
}

/**
 * Solves and reviews one finding, with one second try after a FAIL: the solver gets the review
 * text and its new result is reviewed. Each saved result and review carries its round, so a
 * restart repeats no stored call.
 */
async function work(c: Ctx, g: GapRow): Promise<"pass" | "fail" | "error"> {
  const { store } = c.s;
  // A finding that is no longer open (declined, approved) is not solved.
  if (g.state !== "open") return "fail";
  // A call that failed is tried again on a later poll, up to MODEL_TRIES times in all.
  const tries = store
    .eventsOfKind("retro.solve-error")
    .filter((e) => e.data.finding === g.id && e.data.period === c.period).length;
  if (tries >= MODEL_TRIES) return "fail";
  const finding = g.finding;
  if (finding === null) return "fail";
  const base: SolveInput = {
    finding: { name: g.resource, cause: finding.cause, fix: finding.fix },
    cost: finding.cost,
    metrics: c.s.metrics(),
  };
  let earlierReview: string | undefined;
  for (let round = 1; round <= ROUNDS; round++) {
    const input: SolveInput =
      earlierReview === undefined ? base : { ...base, review: earlierReview };
    const saved = await solved(c, g, round, input);
    if (saved === null) return "error";
    const result = SolverResult.safeParse(saved.data.result);
    // A refused result is no review FAIL: it ends the finding with no second try.
    if (saved.data.ok !== true || !result.success) return "fail";
    const verdict = await reviewed(c, g, round, input, result.data);
    if (verdict === null) return "error";
    if (verdict.verdict === "PASS") return "pass";
    earlierReview = verdict.findings;
  }
  return "fail";
}

/**
 * Reads the tracker for the card that carries the filing key on its last body line, among the
 * cards of the fix project made since the creation began. A renamed card is still found, and
 * the read does not depend on a label or a team. The card id, null when none is there,
 * undefined when the tracker cannot be read.
 */
async function findCard(
  s: SolveSeams,
  project: string,
  key: string,
  since: number,
): Promise<string | null | undefined> {
  const open = openConnection(s.config, project, s.env, s.tracker);
  if (!open.ok) return undefined;
  const target = cardProject(open.value, open.value.project, project);
  const projects = await open.value.tracker.projects();
  if (!projects.ok) return undefined;
  const found = projects.value.find((p) => p.id === target || p.name === target);
  if (found === undefined) return undefined;
  const cards = await open.value.tracker.cardsOfProject(found.id);
  if (!cards.ok) return undefined;
  for (const c of cards.value) {
    if (c.createdAt !== 0 && c.createdAt < since - DAY_MS) continue;
    const detail = await open.value.tracker.card(trackerId(c.id));
    if (!detail.ok) return undefined;
    if (detail.value.description.split("\n").some((l) => l.trim() === `Filing key: ${key}`))
      return c.id;
  }
  return null;
}

/**
 * Stores that the card exists and, in the same write, that devd approved the finding with this
 * card as its fix, so the 7-day check of the gap step runs. A finding that is no longer open is
 * left as it is.
 */
function markCreated(
  c: Ctx,
  g: GapRow,
  key: string,
  card: string,
  extra: Record<string, z.core.util.JSONType>,
): void {
  const { store } = c.s;
  ownedWrite(store, c.period, c.token, () => {
    store.appendEvent("retro.solve-created", { period: c.period, key, card, ...extra });
    const now = store.listGaps().find((x) => x.id === g.id);
    if (now === undefined || now.state !== "open") return;
    const approval = store.addGapChange(g.id, "answer", "devd", {
      answer: "approve",
      reason: "the slow loop filed the fix card",
      cards: now.cards,
    });
    store.addGapChange(g.id, "fix-card", "devd", { approval, card });
    store.saveGap({ ...now, state: "approved", waiting_at: null });
  });
}

/** Creates the card of a reserved filing, or reconciles an earlier creation of uncertain result. */
async function create(
  c: Ctx,
  g: GapRow,
  r: SolverResult,
  key: string,
  project: string,
): Promise<Outcome> {
  const { s } = c;
  const { title, body } = cardText(g, r, key);
  const open = openConnection(s.config, project, s.env, s.tracker);
  if (!open.ok) return { state: "blocked", why: describeCardError(open.error) };
  const started = s.store.eventWhere("retro.solve-create-start", { key }, "newest");
  if (started !== null) {
    // An earlier creation may have reached the tracker: read before any second write.
    const found = await findCard(s, project, key, started.at);
    if (found === undefined) return { state: "blocked", why: "the tracker cannot be read" };
    if (found !== null) {
      markCreated(c, g, key, found, { reconciled: true });
      return { state: "done", how: `card ${found}` };
    }
  }
  // A finding that is no longer open (declined since the reservation) gets no card.
  if (g.state !== "open") {
    save(c, "retro.solve-released", { key, why: "the finding is not open" });
    return { state: "done", how: "the finding is not open" };
  }
  const target = await newCardTarget(
    open.value,
    cardProject(open.value, open.value.project, project),
  );
  if (!target.ok) return { state: "blocked", why: describeCardError(target.error) };
  // The milestone is read before the filing starts, so a failed lookup files nothing and the
  // next run tries again.
  const inProject = cardProject(open.value, open.value.project, project);
  const milestone = await createMilestone(s.store, open.value, inProject, undefined);
  if (!milestone.ok) return { state: "blocked", why: describeCardError(milestone.error) };
  save(c, "retro.solve-create-start", { key });
  const created = await open.value.tracker.createCard({
    title,
    description: body,
    project: inProject,
    milestone: milestone.value,
    state: "todo",
    ...teamAndParent(target.value),
  });
  if (!created.ok) {
    // A tracker that guarantees no card was made frees the allowance; any other failure may
    // have made one, and blocks a second creation until the next run reads the tracker.
    if ("noCard" in created.error && created.error.noCard === true)
      save(c, "retro.solve-released", { key, why: created.error.kind });
    return { state: "blocked", why: `card not filed (${created.error.kind})` };
  }
  markCreated(c, g, key, created.value.id, {});
  return { state: "done", how: `card ${created.value.id}` };
}

/** The filings of the day that still hold the allowance. */
const filedOn = (store: Store, day: string): number =>
  store
    .eventsOfKind("retro.solve-filing")
    .filter(
      (e) =>
        e.data.day === day &&
        !store.eventExists("retro.solve-released", { key: String(e.data.key) }),
    ).length;

/**
 * Solves and reviews the findings of a period, and reserves the one card of the day for the
 * accepted finding of the largest cost. Null when there is nothing to file, with the reason.
 */
async function choose(
  c: Ctx,
  day: string,
): Promise<{ done: string } | { reserved: true } | { blocked: string }> {
  const { s, period, token } = c;
  if (filedOn(s.store, day) >= CARDS_PER_DAY) return { done: "the card of the day is filed" };
  const found = s.store
    .listGaps()
    .filter((g) => g.finding?.run === `retro:${period}` && g.state === "open")
    .sort((a, b) => weightOf(b.finding?.cost ?? {}) - weightOf(a.finding?.cost ?? {}));
  if (found.length === 0) return { done: "no finding" };
  const accepted: GapRow[] = [];
  const failed: GapRow[] = [];
  for (const g of found) {
    const got = await work(c, g);
    if (got === "pass") accepted.push(g);
    if (got === "error") failed.push(g);
  }
  const best = accepted[0];
  // A finding of larger cost that has no verdict yet may still win: the next poll tries it again.
  const weight = (g: GapRow): number => weightOf(g.finding?.cost ?? {});
  if (failed.some((g) => best === undefined || weight(g) > weight(best)))
    return { blocked: "a model call failed" };
  if (best === undefined) return { done: "no accepted finding" };
  // The allowance is checked and reserved in one transaction, across all periods.
  const reserved = ownedWrite(s.store, period, token, () => {
    if (filedOn(s.store, day) >= CARDS_PER_DAY) return false;
    s.store.appendEvent("retro.solve-filing", {
      period,
      key: `${costKey(period, best.id)}:${s.store.eventsOfKind("retro.solve-filing").filter((e) => e.data.period === period).length + 1}`,
      finding: best.id,
      day,
    });
    return true;
  });
  return reserved ? { reserved: true } : { done: "the card of the day is filed" };
}

/** The run of one claimed period: its findings, its one card, and `retro.solve-done`. */
export async function runPeriod(s: SolveSeams, period: string, token: string): Promise<Outcome> {
  const c: Ctx = { s, period, token };
  const done = (how: string): Outcome => {
    finishPeriod(s.store, period, token, how);
    return { state: "done", how };
  };
  const project = fixProjectOf(s.config);
  if (project === undefined) return done("no fix project");
  // A creation of uncertain result, of any other period, is settled first.
  const other = openFilings(s.store).find((f) => f.period !== period);
  if (other !== undefined) return { state: "blocked", why: `filing ${other.key} is unresolved` };
  // The filing of this period that still holds its allowance: a released one starts again.
  const mine = () =>
    s.store
      .eventsOfKind("retro.solve-filing")
      .filter(
        (e) =>
          e.data.period === period &&
          !s.store.eventExists("retro.solve-released", { key: String(e.data.key) }),
      )
      .at(-1);
  if (mine() === undefined) {
    const chosen = await choose(c, localDay(s.config, s.clock.now()));
    if ("done" in chosen) return done(chosen.done);
    if ("blocked" in chosen) return { state: "blocked", why: chosen.blocked };
  }
  const filing = mine();
  if (filing === undefined) return { state: "blocked", why: "no filing" };
  const key = String(filing.data.key);
  if (s.store.eventExists("retro.solve-created", { key })) return done("card filed");
  const id = Number(filing.data.finding);
  const g = s.store.listGaps().find((x) => x.id === id);
  const saved = s.store.eventWhere("retro.solve-result", { period, finding: id }, "newest");
  const result = SolverResult.safeParse(saved?.data.result);
  if (g === undefined || !result.success) return { state: "blocked", why: "saved result missing" };
  const made = await create(c, g, result.data, key, project);
  return made.state === "done" ? done(made.how) : made;
}

const SOLVER_TASK = `You are the solver of the slow loop of devd. Below is one finding of the retro: a repeated loss, its cause and a first idea of a fix. Find the root-cause condition in the code that the finding states and propose ONE change that removes it. If the code has no such condition, say so in the condition field, make the change field say that no change is needed, and do not invent another cause. Set measuring_fault to an empty string unless the change edits how a measure is counted. Reply with the typed result only.`;

export const SOLVER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    condition: { type: "string" },
    change: { type: "string" },
    measuring_fault: { type: "string" },
  },
  required: ["condition", "change", "measuring_fault"],
};

export const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: { verdict: { type: "string", enum: ["PASS", "FAIL"] }, findings: { type: "string" } },
  required: ["verdict", "findings"],
};

const findingText = (i: SolveInput): string =>
  `${i.review === undefined ? "" : `Your earlier proposal failed this review. Answer it:\n${i.review.slice(0, 8_000)}\n\n`}Finding ${i.finding.name}\nCause: ${i.finding.cause}\nFirst idea of a fix: ${i.finding.fix}\nLoss in 7 days: ${JSON.stringify(i.cost)}\n\nMeasures of \`devd metrics top --json\`:\n${i.metrics.slice(0, 20_000)}`;

/** The real model calls: the configured spec reviewers, one call each, with a token cap. */
async function realSeams(
  deps: CliDeps,
  config: Config,
  store: Store,
): Promise<Pick<SolveSeams, "solve" | "review" | "metrics"> | string> {
  const settings = await reviewSettingsOf(deps, config, "spec");
  if (!settings.ok) return settings.error;
  const home = devdHome(deps.env);
  const reviewer = fallbackReviewer("spec", reviewSlotsOf(settings.value), deps.reviewer, {
    clock: deps.clock,
    logger: new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock),
    version: deps.toolVersion,
  });
  const project = fixProjectOf(config);
  const repo = project === undefined ? undefined : config.projects?.[project]?.repo;
  const call = async (prompt: string, schema: object): Promise<Answer<unknown>> => {
    const reply = await reviewer.review(prompt.slice(0, PROMPT_CHARS), {
      schema,
      timeoutMs: CALL_MS,
      ...(repo === undefined ? {} : { checkout: repo }),
    });
    if (!reply.ok) {
      const reason = describeReviewerError(reply.error);
      return isRateLimited(reply.error)
        ? { ok: false, reason, limited: true }
        : { ok: false, reason };
    }
    const out = reply.value.usage?.output_tokens ?? 0;
    // The spend of the trial is read from these rows: tokens always, dollars when the tool says.
    store.appendEvent("retro.solve-call", {
      input_tokens: reply.value.usage?.input_tokens ?? 0,
      output_tokens: out,
      ...(reply.value.cost_usd === undefined ? {} : { cost_usd: reply.value.cost_usd }),
    });
    if (out > MAX_OUTPUT_TOKENS)
      return {
        ok: false,
        final: true,
        reason: `the reply used ${out} output tokens; the cap is ${MAX_OUTPUT_TOKENS}`,
      };
    return reply.value.structured === undefined
      ? { ok: false, reason: "the model gave no typed reply" }
      : { ok: true, value: reply.value.structured };
  };
  return {
    metrics: () => {
      const end = Math.floor(deps.clock.now() / 86_400_000) * 86_400_000;
      return JSON.stringify(displayTop(buildTop(readTopInput(store, config, end, 7), end, 7)));
    },
    solve: (i) => call(`${SOLVER_TASK}\n\n${findingText(i)}`, SOLVER_SCHEMA),
    review: async (i) => {
      const got = await call(
        `You review the proposal of a solver against the code of devd. Read the code. PASS only when the root-cause condition is the cause that the finding states, that cause really exists in the code, and the change removes it. A proposal that drops the stated cause for a different one FAILs. It also FAILs when it says the cause is not in the code, says no change is needed, or proposes no change. Judge nothing else: no metric or target is proposed. Otherwise FAIL and say why.\n\n${findingText(i)}\n\nProposal:\n${JSON.stringify(i.result, null, 2)}`,
        REVIEW_SCHEMA,
      );
      if (!got.ok) return got;
      const parsed = z
        .strictObject({ verdict: z.enum(["PASS", "FAIL"]), findings: z.string() })
        .safeParse(got.value);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : { ok: false, reason: "the review reply did not match its schema" };
    },
  };
}

const USAGE =
  "usage: devd retro solve --once\n  Runs the slow loop of one queued retro period: a solver and a reviewer for each finding, and\n  one Todo card for the accepted finding of the largest cost. The tick queues the period; devd\n  poll starts this command. It reads the tracker and writes only that one card.\n";

/**
 * The claim this process runs under: the one a poll made for it (period and token in the
 * environment), else a claim of its own through the same admission. A text is a refusal; the
 * empty text means no queued period is free.
 */
function admit(
  store: Store,
  deps: CliDeps,
  alive: Alive,
): { period: string; token: string } | string {
  const period = deps.env[SOLVE_PERIOD_ENV];
  const token = deps.env[SOLVE_TOKEN_ENV];
  if (period !== undefined && token !== undefined)
    return attachChild(store, period, token, selfProc())
      ? { period, token }
      : `the claim of ${period} is not this process's`;
  for (const p of pendingPeriods(store)) {
    const got = claimPeriod(store, p, selfProc(), alive);
    if (got.ok) return { period: p, token: got.token };
  }
  return "";
}

type SeamsOf = (
  deps: CliDeps,
  config: Config,
  store: Store,
) => Promise<Pick<SolveSeams, "solve" | "review" | "metrics"> | string>;

/** The claimed run of one period; the exit code. */
async function solveOne(
  store: Store,
  config: Config,
  deps: CliDeps,
  alive: Alive,
  seamsOf: SeamsOf,
): Promise<number> {
  const admitted = admit(store, deps, alive);
  if (typeof admitted === "string") {
    if (admitted === "") deps.out("no queued period is free\n");
    else deps.err(`devd retro solve: ${admitted}\n`);
    return admitted === "" ? EXIT_OK : EXIT_FAIL;
  }
  const { period, token } = admitted;
  const seams = await seamsOf(deps, config, store);
  if (typeof seams === "string") {
    releaseClaim(store, period, token, seams);
    deps.err(`devd retro solve: ${seams}\n`);
    return EXIT_FAIL;
  }
  const outcome = await runPeriod(
    {
      store,
      config: config,
      env: deps.env,
      clock: deps.clock,
      tracker: deps.tracker,
      warn: (line) => deps.err(`devd retro solve: ${line}\n`),
      ...seams,
    },
    period,
    token,
  );
  if (outcome.state === "done") {
    deps.out(`${period}: done, ${outcome.how}\n`);
    return EXIT_OK;
  }
  deps.err(`devd retro solve: ${period}: ${outcome.why}\n`);
  return EXIT_FAIL;
}

/** `devd retro solve --once`: the exit code. `alive` is a seam for the process check. */
export async function retroSolveCommand(
  args: readonly string[],
  deps: CliDeps,
  alive: Alive = processAlive,
  seamsOf: SeamsOf = realSeams,
): Promise<number> {
  const parsed = parseCommand(
    args,
    { once: { type: "boolean" } },
    z.strictObject({ once: z.literal(true) }),
    z.tuple([z.literal("solve")]),
  );
  if (!parsed.ok) {
    deps.err(`devd retro solve: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err("devd retro solve: the config cannot be read\n");
    return EXIT_USAGE;
  }
  if (config.value.retro?.enabled !== true) {
    deps.out("retro is off\n");
    return EXIT_OK;
  }
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd retro solve: ${describeStoreError(opened.error)}\n`);
    return EXIT_FAIL;
  }
  const store = opened.value;
  try {
    return await solveOne(store, config.value, deps, alive, seamsOf);
  } catch (e) {
    deps.err(
      `devd retro solve: ${e instanceof Superseded ? e.message : e instanceof Error ? e.message : String(e)}\n`,
    );
    return EXIT_FAIL;
  } finally {
    store.close();
  }
}
