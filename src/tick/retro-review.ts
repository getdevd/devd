import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../cli/deps.ts";
import { reviewSettingsOf, reviewSlotsOf } from "../cli/ledger-of.ts";
import { specPrompt } from "../cli/review-spec.ts";
import { SPEC_REPLY_SCHEMA } from "../cli/review-spec-slow.ts";
import { type Config, devdHome } from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { run } from "../core/run.ts";
import { fallbackReviewer } from "../gates/review/fallback.ts";
import { describeReviewerError, isRateLimited } from "../gates/review/reviewer.ts";
import type { RetroReview, RetroReviewInput } from "./retro-types.ts";

/** The longest a review script may run (ms). */
const SCRIPT_TIMEOUT_MS = 60_000;

/** The reply schema of a proposal review: the spec review's fields and the answer to the question. */
const RETRO_REPLY_SCHEMA = {
  ...SPEC_REPLY_SCHEMA,
  properties: {
    ...SPEC_REPLY_SCHEMA.properties,
    fix_answer: { type: "string", enum: ["cause", "symptom"] },
    fix_reason: { type: "string" },
    existing_card: { type: "string" },
  },
  required: [...SPEC_REPLY_SCHEMA.required, "fix_answer", "fix_reason", "existing_card"],
};

const Reply = z.object({
  verdict: z.enum(["PASS", "FAIL"]),
  review_text: z.string(),
  fix_answer: z.enum(["cause", "symptom"]).nullable().optional(),
  fix_reason: z.string().optional(),
  existing_card: z.string().optional(),
});

/** The reply a local review script prints: one JSON object. */
const ScriptReply = z.strictObject({
  verdict: z.enum(["PASS", "FAIL"]),
  answer: z.enum(["cause", "symptom"]).nullable(),
  reason: z.string(),
  findings: z.string(),
  existing_card: z.string().nullable().optional(),
});

/** The prompt of one round: the spec review of the proposal, the problem record and the question. */
function retroReviewPrompt(input: RetroReviewInput): string {
  const earlier =
    input.earlier.length === 0
      ? ""
      : `\n\nFindings of the earlier rounds:\n${input.earlier.map((f, i) => `Round ${i + 1}: ${f}`).join("\n")}`;
  return `${specPrompt(input.proposal, undefined, null, [], true)}

The card above is a proposal of the retro for one problem. The problem record, computed by code:
${JSON.stringify(input.problem, null, 2)}

Blocking question (round ${input.round}). Answer it in the fields fix_answer and fix_reason. ${input.question} ${input.demand} Fill existing_card with the id of an open card that already removes this cause, else an empty string. A FAIL for any reason, an answer of symptom and a missing reason all return the proposal to its solver.${earlier}`;
}

type Seams = { readonly deps: CliDeps; readonly config: Config; readonly home: string };

/** A local review script: it gets the path of the round's input file and prints one JSON reply. */
async function scriptReview(
  { deps, config, home }: Seams,
  cmd: string,
  input: RetroReviewInput,
): Promise<RetroReview> {
  const logger = loggerOf(deps, config);
  const dir = join(home, "retro");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `review-p${input.problem.id}-r${input.round}.json`);
  writeFileSync(file, JSON.stringify({ ...input, prompt: retroReviewPrompt(input) }, null, 2));
  const res = await run(
    { cmd, args: [file], purpose: "retro review script", timeoutMs: SCRIPT_TIMEOUT_MS },
    { clock: deps.clock, logger },
  );
  if (!res.ok || res.value.exitCode !== 0) return { ok: false, reason: "the review script failed" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.value.stdout);
  } catch {
    return { ok: false, reason: "the review script printed no JSON" };
  }
  const r = ScriptReply.safeParse(parsed);
  return r.success
    ? { ok: true, ...r.data, existing_card: r.data.existing_card ?? null }
    : { ok: false, reason: "the review script reply did not match its schema" };
}

const loggerOf = (deps: CliDeps, config: Config): JsonlFileLogger =>
  new JsonlFileLogger(config.log_path ?? join(devdHome(deps.env), "devd.log"), deps.clock);

/** The configured spec reviewers, called once with the prompt of the round. */
async function modelReview({ deps, config }: Seams, input: RetroReviewInput): Promise<RetroReview> {
  const settings = await reviewSettingsOf(deps, config, "spec");
  if (!settings.ok) return { ok: false, reason: settings.error };
  const reviewer = fallbackReviewer("spec", reviewSlotsOf(settings.value), deps.reviewer, {
    clock: deps.clock,
    logger: loggerOf(deps, config),
    version: deps.toolVersion,
  });
  const reply = await reviewer.review(retroReviewPrompt(input), { schema: RETRO_REPLY_SCHEMA });
  if (!reply.ok) {
    const reason = describeReviewerError(reply.error);
    return isRateLimited(reply.error)
      ? { ok: false, reason, limited: true }
      : { ok: false, reason };
  }
  const parsed = Reply.safeParse(reply.value.structured);
  if (!parsed.success) return { ok: false, reason: "the review reply did not match its schema" };
  const r = parsed.data;
  const existing = (r.existing_card ?? "").trim();
  return {
    ok: true,
    verdict: r.verdict,
    answer: r.fix_answer ?? null,
    reason: r.fix_reason ?? "",
    findings: r.review_text,
    existing_card: existing === "" ? null : existing,
  };
}

/**
 * The real review call of a proposal: the spec review of the proposal text with the problem
 * record and the one extra blocking question. With `DEVD_RETRO_REVIEW_CMD` set, that one
 * executable reviews instead, as `scriptReview` says.
 */
export function realRetroReview(
  deps: CliDeps,
  config: Config,
  home: string,
): (input: RetroReviewInput) => Promise<RetroReview> {
  return (input) => {
    const cmd = deps.env.DEVD_RETRO_REVIEW_CMD;
    const seams = { deps, config, home };
    return cmd !== undefined && cmd !== ""
      ? scriptReview(seams, cmd, input)
      : modelReview(seams, input);
  };
}
