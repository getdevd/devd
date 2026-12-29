import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../cli/deps.ts";
import { reviewSettingsOf, reviewSlotsOf } from "../cli/ledger-of.ts";
import { groomReview } from "../cli/review-spec.ts";
import { freshSpecCheckout } from "../cli/review-spec-evidence.ts";
import { BUILTIN_CAPABILITIES } from "../core/capability-names.ts";
import {
  ACTORS,
  CRITERION_KINDS,
  FIELDS,
  LATE_FIELDS,
  NEED_NAMES,
  REQUIRED_FIELDS,
} from "../core/card-criteria.ts";
import { type Config, devdHome, loadRepoConfig } from "../core/config.ts";
import { CardRef } from "../core/ids.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { projectRepositories } from "../core/repositories.ts";
import { run } from "../core/run.ts";
import type { Store } from "../core/store.ts";
import { fallbackReviewer } from "../gates/review/fallback.ts";
import { describeReviewerError, isRateLimited } from "../gates/review/reviewer.ts";
import { GROOM_WRITER_TIMEOUT_MS, type GroomSeams, type Usage } from "./groom-state.ts";

const KIND_ENUM = z.enum(["goal_question", "two_goals", "flaw"]);
const CLASSIFY_SCHEMA = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          finding: { type: "string" },
          kind: { type: "string", enum: [...KIND_ENUM.options] },
        },
        required: ["finding", "kind"],
        additionalProperties: false,
      },
    },
  },
  required: ["findings"],
  additionalProperties: false,
};
const Classified = z.strictObject({
  findings: z.array(z.strictObject({ finding: z.string(), kind: KIND_ENUM })),
});

/** The two flags the groom exits on, from the one kind the classifier gave each finding. */
export function classifiedOf(
  structured: unknown,
): { twoGoals: boolean; goalQuestion: boolean } | null {
  const parsed = Classified.safeParse(structured);
  if (!parsed.success) return null;
  const kinds = parsed.data.findings.map((f) => f.kind);
  return { twoGoals: kinds.includes("two_goals"), goalQuestion: kinds.includes("goal_question") };
}

const WRITER_SCHEMA = {
  type: "object",
  properties: { title: { type: "string" }, card_text: { type: "string" } },
  required: ["title", "card_text"],
  additionalProperties: false,
};
const Written = z.strictObject({ title: z.string().min(1), card_text: z.string().min(1) });

const CLASSIFY_PROMPT = `Below is one finding of a spec review of one devd card. List it as one entry and give it one kind. goal_question: the finding asks what the card is for or leaves the goal open: who the user or reader is, what result is wanted, which command or product is meant, and only a person (the owner) can say it. two_goals: the finding says the card has two separate goals and must be split. flaw: any other finding, one that a rewrite of the card text can fix. Reply:\n\n`;

/** The description of a criterion line, built from the lists that the parser uses. */
function lineFormats(): string {
  const optional = FIELDS.filter((f) => !REQUIRED_FIELDS.includes(f) && !LATE_FIELDS.includes(f));
  const form = FIELDS.map((f) => {
    const mark = REQUIRED_FIELDS.includes(f) ? "" : " (optional)";
    return `${f}: <${f}>${mark}`;
  }).join(" | ");
  return `Card line formats. A decided line: 'D<n> | scope: <path> | topic: <topic> | reason: <reason>'. A criterion line: 'C<n> | ${form}'. The fields come in that order. The kinds are: ${CRITERION_KINDS.join(", ")}. The actors are: ${ACTORS.join(", ")}. A kind of ${CRITERION_KINDS.filter((k) => k === "post-deploy" || k === "e2e").join(" or ")} needs the fields ${LATE_FIELDS.join(", ")} too. The fields ${optional.join(", ")} may be left out. The tools field lists capabilities, and you leave it out when no listed capability is needed. The capabilities are: ${[...BUILTIN_CAPABILITIES, "tool-<program>", ...NEED_NAMES].join(", ")}. A program such as bun or git is not a capability by its bare name; use tool-bun or leave tools out. A run is one or more backticked commands. When a criterion names a file that the card creates and the checkout does not have, a test file too, that same criterion line says so in its assert: '(new file) The card adds <path>.' Do this for each such file, also when no finding asks for it, and never for a file that the checkout has. When the card has no '## Open decisions' section, add that section at the end of the card with the single line none, also when no finding asks for it; when the card has the section, keep it as it is. A removal entry has a topic that starts with a removal word and a 'kept-by:' field in its reason; keep each such field. To remove a criterion, delete its line, keep the numbers of the other criteria and leave the gap; devd numbers them again.`;
}

const READ_ONLY = `The working directory is a read-only checkout of the repo at origin. Read, Grep and Glob are available inside it; run no command and write nothing. Read the files that a finding names before you change the card.`;

/** The prompt of the writer call; a test reads it. @public */
export const WRITER_PROMPT = `You rewrite one devd card so that the findings of its spec review no longer apply. Change only what a finding asks for. Copy the title, the whole goal section (the '## What' section, or the '## Goal' section when the card has that heading; keep its heading and add and change no character in it) and every 'D<n>' line exactly as they are, unless a finding quotes that part or names its id; put new detail into the numbered criteria instead. A card with no goal section or no criteria section gets both, under '## Goal' and '## Acceptance criteria', built only from the words of the card. Remove no numbered criterion unless a finding names it. Keep the card about the same size. Answer only in the structured fields: the title and the full new card text. ${lineFormats()}\n\n`;

/** The tokens and cost of a reply, as the groom records them. */
function usageOf(reply: {
  readonly usage: {
    readonly input_tokens: number;
    readonly cache_read_tokens: number;
    readonly cache_creation_tokens: number;
    readonly output_tokens: number;
  } | null;
  readonly cost_usd?: number;
}): Usage {
  const u = reply.usage;
  return {
    input_tokens: u === null ? 0 : u.input_tokens + u.cache_read_tokens + u.cache_creation_tokens,
    output_tokens: u?.output_tokens ?? 0,
    cost_usd: reply.cost_usd ?? 0,
  };
}

type Reviewer = ReturnType<typeof fallbackReviewer>;

/** One structured call of the reviewer; the checkout, when there is one, is removed after it. */
async function askReviewer(
  reviewer: Reviewer,
  prompt: string,
  schema: object,
  timeoutMs: number | undefined,
  fresh: { readonly dir: string; readonly remove: () => void } | undefined,
): Promise<
  { ok: true; structured: unknown; usage: Usage } | { ok: false; reason: string; limited?: boolean }
> {
  try {
    const reply = await reviewer.review(
      fresh === undefined ? prompt : `${READ_ONLY}\n\n${prompt}`,
      {
        schema,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(fresh === undefined ? {} : { checkout: fresh.dir }),
      },
    );
    return reply.ok
      ? { ok: true, structured: reply.value.structured, usage: usageOf(reply.value) }
      : {
          ok: false,
          reason: describeReviewerError(reply.error),
          ...(isRateLimited(reply.error) ? { limited: true } : {}),
        };
  } finally {
    fresh?.remove();
  }
}

/**
 * The real calls of the groom. The review is the shared spec review; the classifier and the
 * writer are one-shot structured calls to the configured spec reviewers, with no checkout and
 * so no tool. A file is read from the project's repo at its default branch with `git show`.
 */
export function realGroomSeams(
  deps: CliDeps,
  config: Config,
  home: string,
  store: Store,
): GroomSeams {
  type Called =
    | { ok: true; structured: unknown; usage: Usage }
    | { ok: false; reason: string; limited?: boolean };
  const call = async (
    project: string,
    prompt: string,
    schema: object,
    timeoutMs?: number,
    withCheckout = false,
  ): Promise<Called> => {
    const settings = await reviewSettingsOf(deps, config, "spec", project);
    if (!settings.ok) return { ok: false, reason: settings.error };
    const logger = new JsonlFileLogger(
      config.log_path ?? join(devdHome(deps.env), "devd.log"),
      deps.clock,
    );
    const reviewer = fallbackReviewer("spec", reviewSlotsOf(settings.value), deps.reviewer, {
      clock: deps.clock,
      logger,
      version: deps.toolVersion,
    });
    const made = withCheckout
      ? await writerCheckout(deps, config, project, reviewer, logger)
      : null;
    if (made !== null && !made.ok) return { ok: false, reason: made.error };
    const fresh = made?.value;
    return askReviewer(reviewer, prompt, schema, timeoutMs, fresh);
  };
  return {
    review: (card, project) =>
      groomReview({ card: CardRef.parse(card), project, config, home, shell: deps, store }),
    classify: async (findings, project) => {
      const out = await call(project, CLASSIFY_PROMPT + findings, CLASSIFY_SCHEMA);
      if (!out.ok) return out;
      const kinds = classifiedOf(out.structured);
      return kinds !== null
        ? { ok: true, ...kinds, usage: out.usage }
        : { ok: false, reason: "the classifier reply did not match its schema" };
    },
    write: async (input, project) => {
      const discarded =
        input.discarded === undefined || input.discarded === ""
          ? ""
          : `\n\n## Your last output was discarded\n${input.discarded}`;
      const files = input.files.map((f) => `### ${f.path}\n${f.text}`).join("\n\n");
      const prompt = `${WRITER_PROMPT}## Title\n${input.title}\n\n## Card text\n${input.text}\n\n## Findings\n${input.findings}\n\n## Cited files\n${files}${discarded}`;
      const out = await call(project, prompt, WRITER_SCHEMA, GROOM_WRITER_TIMEOUT_MS, true);
      if (!out.ok) return out;
      const parsed = Written.safeParse(out.structured);
      return parsed.success
        ? { ok: true, title: parsed.data.title, text: parsed.data.card_text, usage: out.usage }
        : { ok: false, reason: "the writer reply did not match its schema" };
    },
    readFile: (project, path) => readAtDefault(deps, config, home, project, path),
  };
}

/** The writer reads a fresh read-only checkout at origin, made as for the spec reviewer; null when the reviewer reads none. */
async function writerCheckout(
  deps: CliDeps,
  config: Config,
  project: string,
  reviewer: { readonly readsCheckout: boolean },
  logger: JsonlFileLogger,
) {
  if (!reviewer.readsCheckout) return null;
  return freshSpecCheckout(config, project, deps.cwd, deps.env, {
    clock: deps.clock,
    logger,
    ...(deps.specGitExec === undefined ? {} : { runOverride: deps.specGitExec }),
  });
}

/** The default branch of the repo config at `repo`; null when the config is unreadable. */
function defaultBranch(repo: string): string | null {
  const path = join(repo, ".devd", "config.json");
  if (!existsSync(path)) return "main";
  const loaded = loadRepoConfig(path);
  return loaded.ok ? loaded.value.default_branch : null;
}

/** The text of a file of the project's repo at its default branch (origin's when it has one). */
async function readAtDefault(
  deps: CliDeps,
  config: Config,
  home: string,
  project: string,
  path: string,
): Promise<string | null> {
  if (path.startsWith("/") || path.split("/").includes("..")) return null;
  const logger = new JsonlFileLogger(
    config.log_path ?? join(devdHome(deps.env), "devd.log"),
    deps.clock,
  );
  for (const repo of projectRepositories(config, project, home)) {
    const branch = defaultBranch(repo.path);
    if (branch === null) continue;
    for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
      const shown = await run(
        {
          cmd: "git",
          purpose: "groom: read a cited file",
          args: ["-C", repo.path, "show", `${ref}:${path}`],
          timeoutMs: 20_000,
        },
        { clock: deps.clock, logger },
      );
      if (shown.ok && shown.value.exitCode === 0) return shown.value.stdout;
    }
  }
  return null;
}
