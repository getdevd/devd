import { z } from "zod";
import { err, ok, type Result } from "../core/result.ts";
import {
  describeRunError,
  type RunDeps,
  type RunError,
  type RunOutput,
  type RunRequest,
  run,
} from "../core/run.ts";
import type {
  BranchRule,
  CheckResult,
  CheckState,
  CodeHost,
  CodeHostError,
  CodeHostFactory,
  Protection,
  PrState,
  PullRequest,
  Read,
  Unreadable,
} from "./code-host.ts";

const GH = "gh";
/** The one place a `gh` process starts; every caller in src/vcs/ goes through it. */
export function startGh(
  req: Omit<RunRequest, "cmd">,
  deps: RunDeps,
): Promise<Result<RunOutput, RunError>> {
  return run({ ...req, cmd: GH }, deps);
}

const PR_FIELDS = "number,url,state,headRefOid,body,mergedAt,mergeCommit,changedFiles,createdAt";

const Pr = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  headRefOid: z.string(),
  body: z.string(),
  mergedAt: z.string().nullable(),
  mergeCommit: z.object({ oid: z.string() }).nullable(),
  changedFiles: z.number().int().nonnegative(),
  createdAt: z.string(),
});

const PrStateView = z.object({
  headRefOid: z.string(),
  mergeStateStatus: z.string(),
  reviewDecision: z.string().nullable(),
  autoMergeRequest: z.object({}).loose().nullable(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  mergedBy: z.object({ login: z.string() }).loose().nullable(),
  mergeCommit: z.object({ oid: z.string() }).nullable(),
});

const RunPage = z.object({
  total_count: z.number().int().nonnegative(),
  check_runs: z.array(
    z.object({
      id: z.number().int(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      details_url: z.string().nullish(),
    }),
  ),
});

const StatusPage = z.object({
  total_count: z.number().int().nonnegative(),
  statuses: z.array(z.object({ id: z.number().int(), context: z.string(), state: z.string() })),
});

const Rules = z.array(z.object({ type: z.string(), parameters: z.unknown().optional() }).loose());

const ProtectionView = z.object({
  required_status_checks: z
    .object({
      contexts: z.array(z.string()),
      checks: z.array(z.object({ context: z.string() }).loose()),
    })
    .loose()
    .nullish(),
  required_pull_request_reviews: z
    .object({ required_approving_review_count: z.number().int().nonnegative() })
    .loose()
    .nullish(),
});

const ErrorBody = z.object({ message: z.string(), status: z.string().optional() }).loose();
const NOT_PROTECTED = "Branch not protected";

/** A finished check run succeeded only with the `success` conclusion; else it failed. */
function checkRunState(status: string, conclusion: string | null): CheckState {
  if (status !== "completed") return "pending";
  return conclusion === "success" ? "success" : "failure";
}

function statusState(state: string): CheckState {
  if (state === "success") return "success";
  return state === "pending" ? "pending" : "failure";
}

const unreadable = (detail: string): Unreadable => ({ kind: "unreadable", detail });
const read = <T>(value: T): Read<T> => ({ kind: "read", value });

/**
 * Why the pages are not a full read of one source; null when they are. The ids read must be
 * distinct and as many as `total_count`: a repeat can hide a result that was not read.
 */
function completeness(
  source: string,
  pages: readonly { readonly total_count: number }[],
  items: readonly { readonly id: number }[],
): string | null {
  const total = pages[0]?.total_count;
  if (total === undefined || pages.some((p) => p.total_count !== total)) {
    return `${source}: the pages disagree on total_count, or there are none`;
  }
  if (new Set(items.map((i) => i.id)).size !== items.length) {
    return `${source}: a result id is repeated`;
  }
  return items.length === total
    ? null
    : `${source}: read ${items.length} results, total_count is ${total}`;
}

function toProtection(view: z.output<typeof ProtectionView>): Protection {
  const checks = view.required_status_checks;
  const names = checks ? [...checks.contexts, ...checks.checks.map((c) => c.context)] : [];
  return {
    requiredChecks: [...new Set(names)],
    requiredReviews: view.required_pull_request_reviews?.required_approving_review_count ?? 0,
  };
}

/** A non-zero `gh api` exit that is GitHub's 404 "Branch not protected", the one that is no error. */
function notProtected(out: { stdout: string; stderr: string; timedOut: boolean }): boolean {
  const body = ErrorBody.safeParse(notJson(out.stdout));
  if (out.timedOut || !body.success || body.data.message !== NOT_PROTECTED) return false;
  return body.data.status === "404" || out.stderr.includes("HTTP 404");
}

function notJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toPr(pr: z.infer<typeof Pr>): Result<PullRequest, CodeHostError> {
  const mergedAt = pr.mergedAt === null ? null : Date.parse(pr.mergedAt);
  if (mergedAt !== null && Number.isNaN(mergedAt)) {
    return err({ kind: "bad-response", detail: `mergedAt is not a time: ${pr.mergedAt}` });
  }
  const createdAt = Date.parse(pr.createdAt);
  if (Number.isNaN(createdAt)) {
    return err({ kind: "bad-response", detail: `createdAt is not a time: ${pr.createdAt}` });
  }
  return ok({
    number: pr.number,
    url: pr.url,
    state: pr.state === "OPEN" ? "open" : pr.state === "MERGED" ? "merged" : "closed",
    headSha: pr.headRefOid,
    body: pr.body,
    mergedAt,
    mergeCommit: pr.mergeCommit === null ? null : pr.mergeCommit.oid,
    changedFiles: pr.changedFiles,
    createdAt,
  });
}

/**
 * GitHub through `gh`, in the repo at `cwd` (gh finds the repository from its remote).
 * Every answer is parsed with Zod. The merge is a squash that names the expected head
 * (`--match-head-commit`), so GitHub refuses it when the PR head has moved.
 */
export const githubHost: CodeHostFactory = (deps) => {
  type Raw = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };

  async function ghRaw(
    args: readonly string[],
    stdin?: string,
  ): Promise<Result<Raw, CodeHostError>> {
    const res = await startGh(
      {
        args: [...args],
        purpose: `ship: gh ${args.slice(0, 2).join(" ")}`,
        timeoutMs: Math.max(1, deps.timeoutMs()),
        cwd: deps.cwd,
        env: { ...deps.env },
        ...(stdin === undefined ? {} : { stdin }),
      },
      {
        clock: deps.clock,
        logger: deps.logger,
        ...(deps.runOverride === undefined ? {} : { runOverride: deps.runOverride }),
      },
    );
    if (!res.ok) return err({ kind: "request-failed", detail: describeRunError(res.error) });
    return ok(res.value);
  }

  async function gh(
    args: readonly string[],
    stdin?: string,
  ): Promise<Result<string, CodeHostError>> {
    const raw = await ghRaw(args, stdin);
    if (!raw.ok) return raw;
    const out = raw.value;
    if (out.exitCode !== 0) {
      const detail = out.timedOut ? "timed out" : out.stderr.trim() || `exit ${out.exitCode}`;
      return err({ kind: "request-failed", detail: `gh ${args.slice(0, 2).join(" ")}: ${detail}` });
    }
    return ok(out.stdout);
  }

  async function json<S extends z.ZodType>(
    args: readonly string[],
    schema: S,
  ): Promise<Result<z.output<S>, CodeHostError>> {
    const out = await gh(args);
    if (!out.ok) return out;
    let data: unknown;
    try {
      data = JSON.parse(out.value);
    } catch {
      return err({ kind: "bad-response", detail: `gh ${args.slice(0, 2).join(" ")}: not JSON` });
    }
    const parsed = schema.safeParse(data);
    return parsed.success
      ? ok(parsed.data)
      : err({ kind: "bad-response", detail: z.prettifyError(parsed.error) });
  }

  const host: CodeHost = {
    async findPr(branch) {
      const list = await json(
        ["pr", "list", "--head", branch, "--state", "all", "--limit", "20", "--json", PR_FIELDS],
        z.array(Pr),
      );
      if (!list.ok) return list;
      const pr = list.value.find((p) => p.state !== "CLOSED");
      return pr === undefined ? ok(null) : toPr(pr);
    },

    async openPr(pr) {
      const created = await gh(
        [
          "pr",
          "create",
          "--head",
          pr.branch,
          "--base",
          pr.base,
          "--title",
          pr.title,
          "--body-file",
          "-",
        ],
        pr.body,
      );
      if (!created.ok) return created;
      const found = await host.findPr(pr.branch);
      if (!found.ok) return found;
      return found.value === null
        ? err({ kind: "bad-response", detail: "the new PR was not found" })
        : ok(found.value);
    },

    async prState(pr) {
      const view = await json(
        [
          "pr",
          "view",
          String(pr),
          "--json",
          "headRefOid,mergeStateStatus,reviewDecision,autoMergeRequest,state,mergedBy,mergeCommit",
        ],
        PrStateView,
      );
      if (!view.ok) return unreadable(view.error.detail);
      const v = view.value;
      return read<PrState>({
        headSha: v.headRefOid,
        mergeStateStatus: v.mergeStateStatus,
        reviewDecision: v.reviewDecision ?? "",
        autoMerge: v.autoMergeRequest !== null,
        state: v.state === "OPEN" ? "open" : v.state === "MERGED" ? "merged" : "closed",
        mergedBy: v.mergedBy === null ? null : v.mergedBy.login,
        mergeCommit: v.mergeCommit === null ? null : v.mergeCommit.oid,
      });
    },

    async checksAt(sha) {
      const base = `repos/{owner}/{repo}/commits/${sha}`;
      const runs = await json(
        ["api", "--paginate", "--slurp", `${base}/check-runs?per_page=100&filter=all`],
        z.array(RunPage),
      );
      if (!runs.ok) return unreadable(runs.error.detail);
      const statuses = await json(
        ["api", "--paginate", "--slurp", `${base}/status?per_page=100`],
        z.array(StatusPage),
      );
      if (!statuses.ok) return unreadable(statuses.error.detail);
      const asRuns = runs.value.flatMap((p) =>
        p.check_runs.map((c): CheckResult => {
          // An Actions job is named in the details URL: `.../actions/runs/<run>/job/<job>`.
          const job = /\/job\/(\d+)(?:$|[?#])/.exec(c.details_url ?? "")?.[1];
          return {
            source: "check-run",
            id: c.id,
            name: c.name,
            state: checkRunState(c.status, c.conclusion),
            ...(job === undefined ? {} : { jobId: Number(job) }),
            sha,
          };
        }),
      );
      const asStatuses = statuses.value.flatMap((p) =>
        p.statuses.map(
          (c): CheckResult => ({
            source: "status",
            id: c.id,
            name: c.context,
            state: statusState(c.state),
            sha,
          }),
        ),
      );
      const bad =
        completeness("check-run", runs.value, asRuns) ??
        completeness("status", statuses.value, asStatuses);
      if (bad !== null) return unreadable(bad);
      const results = [asRuns, asStatuses].map((items) => items.sort((a, b) => a.id - b.id));
      return read(results.flat());
    },

    async checkLog(id) {
      const out = await gh(["api", `repos/{owner}/{repo}/actions/jobs/${id}/logs`]);
      return out.ok ? read(out.value) : unreadable(out.error.detail);
    },

    async rerunCheck(id) {
      const out = await gh([
        "api",
        "--method",
        "POST",
        `repos/{owner}/{repo}/actions/jobs/${id}/rerun`,
      ]);
      return out.ok ? ok(null) : out;
    },

    async branchRules(branch) {
      const rules = await json(["api", `repos/{owner}/{repo}/rules/branches/${branch}`], Rules);
      if (!rules.ok) return unreadable(rules.error.detail);
      return read(
        rules.value.map((r): BranchRule => ({ type: r.type, parameters: r.parameters ?? null })),
      );
    },

    async branchProtection(branch) {
      const args = ["api", `repos/{owner}/{repo}/branches/${branch}/protection`];
      const raw = await ghRaw(args);
      if (!raw.ok) return unreadable(raw.error.detail);
      const out = raw.value;
      if (out.exitCode !== 0) {
        return notProtected(out)
          ? { kind: "none" }
          : unreadable(`gh api: ${out.timedOut ? "timed out" : `exit ${out.exitCode}`}`);
      }
      const parsed = ProtectionView.safeParse(notJson(out.stdout));
      return parsed.success
        ? read(toProtection(parsed.data))
        : unreadable(z.prettifyError(parsed.error));
    },

    async merge(pr, headSha, message) {
      const merged = await gh(
        [
          "pr",
          "merge",
          String(pr),
          "--squash",
          "--match-head-commit",
          headSha,
          "--subject",
          message.subject,
          "--body-file",
          "-",
        ],
        message.body,
      );
      if (!merged.ok) return merged;
      const view = await json(["pr", "view", String(pr), "--json", PR_FIELDS], Pr);
      return view.ok ? toPr(view.value) : view;
    },
  };
  return host;
};
