import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MemoryLogger } from "../core/log.ts";
import type { Result } from "../core/result.ts";
import { type ClaudeReading, finishGuard, isRefused, openGuard } from "../eval/guard.ts";
import { fallbackReviewer } from "../gates/review/fallback.ts";
import type { ReviewerError, ReviewerReply } from "../gates/review/reviewer.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { specPrompt, specVerdict } from "./review-spec.ts";
import { SPEC_REPLY_SCHEMA, specReviewText, specReviewVerdict } from "./review-spec-slow.ts";

const EXIT_CASE = 2;
const USAGE =
  "usage: devd eval spec-review --cases <dir> --model <claude model id> [--repeat <n>] [--budget-usd <n>]\n";

/** One operator-authored case: a card text and the verdict the reviewer must give. */
const SpecCaseSchema = z.strictObject({
  version: z.literal(1),
  name: z.string().regex(/^[a-z0-9-]+$/),
  expect: z.enum(["PASS", "FAIL"]),
  card: z.string().min(1),
});

type SpecCase = z.infer<typeof SpecCaseSchema>;

/**
 * `devd eval spec-review`: sends each case's card to the real spec-review prompt `--repeat`
 * times (default 3), applies the code verdict rule, and prints one JSON line per run. A case
 * passes when at least two thirds of its runs give the expected verdict.
 */
export async function evalSpecReviewCommand(
  args: readonly string[],
  deps: CliDeps,
): Promise<number> {
  const start = deps.clock.now();
  const parsed = parseCommand(
    args,
    {
      cases: { type: "string" },
      model: { type: "string" },
      repeat: { type: "string" },
      "budget-usd": { type: "string" },
    },
    z.strictObject({
      cases: z.string().min(1),
      model: z.string().min(1),
      repeat: z.coerce.number().int().min(1).max(10).default(3),
      "budget-usd": z.coerce.number().positive().max(1).default(1),
    }),
    z.tuple([]),
  );
  if (!parsed.ok) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const f = parsed.value.flags;
  let cases: SpecCase[];
  try {
    cases = readdirSync(f.cases)
      .filter((n) => n.endsWith(".json"))
      .sort()
      .map((n) => SpecCaseSchema.parse(JSON.parse(readFileSync(join(f.cases, n), "utf8"))));
  } catch (e) {
    deps.err(`devd eval spec-review: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_CASE;
  }
  if (cases.length === 0) {
    deps.err(`devd eval spec-review: no case in ${f.cases}\n`);
    return EXIT_CASE;
  }
  const opened = await openGuard({
    env: deps.env,
    clock: deps.clock,
    start,
    budget: f["budget-usd"],
    claudeModel: f.model,
    codex: false,
    exec: deps.evalCodex,
  });
  if (!opened.ok) {
    deps.err(`devd eval spec-review: ${opened.error}\n`);
    return EXIT_USAGE;
  }
  const guard = opened.value;
  const reviewer = fallbackReviewer("spec", [{ tool: "claude", model: f.model }], deps.reviewer, {
    clock: deps.clock,
    logger: new MemoryLogger(deps.clock),
  });
  const reading = (r: Result<ReviewerReply, ReviewerError>): ClaudeReading => {
    const v = r.ok ? r.value : r.error;
    if (v.cost_usd === undefined) return null;
    const u = v.usage;
    return {
      cost_usd: v.cost_usd,
      tokens:
        u === null
          ? null
          : {
              input: u.input_tokens,
              cache_read: u.cache_read_tokens,
              cache_write: u.cache_creation_tokens,
              output: u.output_tokens,
            },
    };
  };
  const trials = cases.flatMap((c) =>
    Array.from({ length: f.repeat }, (_, i) => ({ c, i: i + 1 })),
  );
  const right = new Map<string, number>();
  await guard.each(
    trials,
    (t) => `${t.c.name}#${t.i}`,
    async ({ c, i }) => {
      const res = await guard.claude(
        (shape, limit) =>
          reviewer.review(specPrompt(c.card, undefined, null, [], false), {
            schema: SPEC_REPLY_SCHEMA,
            timeoutMs: limit(180_000),
            shape,
          }),
        reading,
      );
      const value = isRefused(res) || !res.ok ? null : res.value;
      const text = value === null ? "" : (specReviewText(value.structured) ?? "");
      const verdict =
        value === null ? null : specVerdict(specReviewVerdict(value.structured), text);
      if (verdict === c.expect) right.set(c.name, (right.get(c.name) ?? 0) + 1);
      deps.out(
        `${JSON.stringify({ case: c.name, run: i, expect: c.expect, verdict, review: text })}\n`,
      );
    },
  );
  const failed = cases.some((c) => (right.get(c.name) ?? 0) * 3 < f.repeat * 2);
  deps.out(`${JSON.stringify({ outcome: failed ? "failed" : "passed" })}\n`);
  return finishGuard(guard, deps.out, deps.err, !failed) ? EXIT_OK : EXIT_FAIL;
}
