import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Config, devdHome, HQ_MACHINE, isInstalledEnvironment } from "../core/config.ts";
import { TEMP_MARKER } from "../core/devd-temp.ts";
import type { DeployRun, EventRow } from "../core/store.ts";
import { repoEnvironment } from "../pmv/landed-env.ts";
import { cardRecords } from "../pmv/pmv.ts";
import { hasPostDeploy } from "../pmv/report.ts";
import { fileOnce } from "../poll/gate-drift.ts";
import { repoConfigOf } from "../sessions/roles.ts";
import { describeSessionError } from "../sessions/runner.ts";
import { TICK_DEPLOY_MS, TICK_DEPLOY_READS } from "./calls.ts";
import { pruneDeployDirs } from "./deploy-prune.ts";
import { gateJob } from "./job-gate.ts";
import { unverifiedHeadLine } from "./lines.ts";
import {
  type FlagWritten,
  installedVersionOnce,
  messageOf,
  recordError,
  recordFlag,
  type TickCtx,
  timed,
} from "./pass.ts";
import { landedIn } from "./release-count.ts";
import type { TickSeams } from "./types.ts";

/** What the deploy step reads of a tick's context. */
export type DeployCtx = Pick<
  TickCtx,
  "config" | "store" | "env" | "failed" | "tally" | "tracker" | "phase" | "calls"
> & {
  readonly seams: Pick<TickSeams, "clone" | "head" | "commitsAfter" | "descends" | "reachable">;
  readonly life: {
    readonly runner: Pick<TickCtx["life"]["runner"], "detach">;
    readonly clock: Pick<TickCtx["life"]["clock"], "now">;
  };
};

/** The longest a deploy command may run (ms). */
export const DEPLOY_MS = 3 * 60 * 60 * 1000;

/** How old a launch must be to count as lost: the longest run and 10 min. */
const LOST_AFTER_MS = DEPLOY_MS + 10 * 60 * 1000;

/** The most failed runs a commit gets: the first, and one more after a failure. */
const ATTEMPTS = 2;

/**
 * The exit code of a deploy command that found the release lock held and gave up waiting. It is
 * a deferral: the commit runs again on a later tick and the run counts as no failed attempt.
 */
export const DEPLOY_DEFERRED_EXIT = 75;

/** The runs of a commit that failed, over the projects of a group: a deferral is not one. */
function failedRuns(ctx: DeployCtx, group: readonly string[], commit: string): number {
  let n = 0;
  for (const project of group)
    ctx.store.eachEventNewestFirst("deploy.result", { project, commit }, (e) => {
      if (e.data.exit !== 0 && e.data.exit !== DEPLOY_DEFERRED_EXIT) n++;
      return true;
    });
  return n;
}

/** `DEVD_RELEASE_LOST_MS` (a test hook) replaces the lost-run age when it is a whole number of 60000 or more. */
function lostAfterMs(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.DEVD_RELEASE_LOST_MS;
  if (raw === undefined || !/^\d+$/.test(raw)) return LOST_AFTER_MS;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 60_000 ? n : LOST_AFTER_MS;
}

/** Where the clone of a run and its output file are: under the devd home. */
function deployPaths(ctx: DeployCtx, run: DeployRun): { clone: string; output: string } {
  const dir = join(devdHome(ctx.env), "deploy", run.project, `${run.commit}-${run.attempt}`);
  return { clone: join(dir, "clone"), output: join(dir, "output.txt") };
}

/** Ends a run with no process: `deploy.result` with exit -1, the reason in the output file. */
function fail(ctx: DeployCtx, run: DeployRun, reason: string): void {
  const { output } = deployPaths(ctx, run);
  try {
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, `${reason}\n`, { flag: "a" });
  } catch {
    // The result still names the path; a missing file is the write's own failure.
  }
  ctx.store.appendDeployResultOnce({ ...run, exit: -1, output });
}

/**
 * The newest run of the project with its exit code (null while it has no result), or null.
 * A project has one run at a time, so only its newest launch can be open; both reads use the
 * index.
 */
export function lastRun(
  ctx: DeployCtx,
  project: string,
): { run: DeployRun; id: number; at: number; exit: number | null } | null {
  const last = ctx.store.eventWhere("deploy.launch", { project }, "newest");
  if (last === null) return null;
  const { commit, attempt } = last.data;
  if (typeof commit !== "string" || typeof attempt !== "number") return null;
  const result = ctx.store.eventWhere("deploy.result", { project, commit, attempt }, "newest");
  const exit =
    result === null ? null : typeof result.data.exit === "number" ? result.data.exit : -1;
  return { run: { project, commit, attempt }, id: last.id, at: last.at, exit };
}

/**
 * Clones the commit and starts `devd deploy-exec` outside the tick; the error text, or null.
 * The command is not an argument: the unit manager expands `$` in arguments, so the started
 * process reads the command from the repo config itself.
 */
async function start(
  ctx: DeployCtx,
  repo: string,
  branch: string,
  run: DeployRun,
): Promise<string | null> {
  const paths = deployPaths(ctx, run);
  const argv = [
    "deploy-exec",
    run.project,
    run.commit,
    String(run.attempt),
    paths.clone,
    paths.output,
  ];
  if (argv.some((a) => a.includes("$")))
    return "the project name or the devd home holds a '$', which the unit manager would expand";
  try {
    const dir = dirname(paths.clone);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, TEMP_MARKER),
      `owner=deploy\ncreated=${Math.floor(ctx.life.clock.now() / 1000)}\n`,
      { mode: 0o600 },
    );
    const cloned = await ctx.seams.clone?.(repo, paths.clone, { branch, commit: run.commit });
    if (cloned === undefined) return "this tick has no clone step";
    if (cloned !== null) return cloned;
    const res = await ctx.life.runner.detach(argv);
    return res.ok ? null : describeSessionError(res.error);
  } catch (e) {
    return messageOf(e);
  }
}

/**
 * The repo, default branch and staging command of a project; null when its repo config has no
 * command for the tick (none set, or mode `ask`). The rule and `devd deploy-exec` both read it.
 */
export function deployOf(
  config: Pick<Config, "projects">,
  project: string,
): {
  repo: string;
  branch: string;
  command: readonly string[];
  afterCommits: number | undefined;
} | null {
  const repo = config.projects?.[project]?.repo;
  const repoConfig = repo === undefined ? null : repoConfigOf(repo);
  const command = repoConfig?.release.staging_command;
  if (repo === undefined || repoConfig === null || command === undefined) return null;
  if (repoConfig.release.mode === "ask") return null;
  return {
    repo,
    branch: repoConfig.default_branch,
    command,
    afterCommits: repoConfig.release.after_commits,
  };
}

/** The resolved path of a repo: the real path when it exists, else the absolute path. */
function resolvedRepo(repo: string): string {
  try {
    return realpathSync(repo);
  } catch {
    return resolve(repo);
  }
}

/**
 * The projects that share one deploy with `project`, itself included, in config order: those
 * whose deploy has the same resolved repo path and the same branch. A project with its own repo,
 * or with no deploy, is alone.
 */
export function deployGroup(config: Pick<Config, "projects">, project: string): string[] {
  const own = deployOf(config, project);
  if (own === null) return [project];
  const path = resolvedRepo(own.repo);
  const group: string[] = [];
  for (const [name, p] of Object.entries(config.projects ?? {})) {
    if (name === project) {
      group.push(name);
      continue;
    }
    if (p.repo === undefined || resolvedRepo(p.repo) !== path) continue;
    const other = deployOf(config, name);
    if (other !== null && other.branch === own.branch) group.push(name);
  }
  return group;
}

/** The run that was launched last by any project of the group, with its exit code; null when none. */
function lastGroupRun(ctx: DeployCtx, group: readonly string[]): ReturnType<typeof lastRun> {
  let newest: ReturnType<typeof lastRun> = null;
  for (const project of group) {
    const last = lastRun(ctx, project);
    if (last !== null && (newest === null || last.id > newest.id)) newest = last;
  }
  return newest;
}

/** Flags a head commit that has no stored PASS. The flag event is written once per commit. */
function flagUnverified(
  ctx: DeployCtx,
  project: string,
  commit: string,
  flags: FlagWritten[],
): void {
  const flag: FlagWritten = {
    card: "",
    key: `deploy-unverified:${project}:${commit}`,
    text: unverifiedHeadLine(project, commit),
  };
  // Later passes hand the same flag on, so the escalation goes on to the next level.
  const recorded = ctx.store.eventsWithKey("tick.flag", flag.key).length > 0;
  const written = recorded ? flag : recordFlag(ctx, project, flag);
  if (written !== null) flags.push(written);
}

/**
 * The failed last runs of the project that have no `deploy.repair` record, oldest first. The
 * records are written oldest first, so the walk ends at the newest failure that has one.
 */
function unfiled(ctx: DeployCtx, group: readonly string[]): EventRow[] {
  const found: EventRow[] = [];
  const seen = new Set<string>();
  const repaired = (commit: string) =>
    group.some((project) => ctx.store.eventExists("deploy.repair", { project, commit }));
  // Newest first over the group: the results of the projects are merged by event id.
  const results: EventRow[] = [];
  for (const project of group)
    ctx.store.eachEventNewestFirst("deploy.result", { project }, (e) => {
      results.push(e);
      return typeof e.data.commit !== "string" || !repaired(e.data.commit);
    });
  results.sort((a, b) => b.id - a.id);
  for (const e of results) {
    const { commit, exit } = e.data;
    if (exit === 0 || exit === DEPLOY_DEFERRED_EXIT || typeof commit !== "string") continue;
    if (seen.has(commit)) continue;
    if (failedRuns(ctx, group, commit) < ATTEMPTS) continue;
    if (repaired(commit)) break;
    seen.add(commit);
    found.unshift(e);
  }
  return found;
}

/**
 * Files one urgent bug card for a commit whose last run failed too, once for each commit. While
 * the last such card of the project is open, a later failed commit adds a comment to it. A
 * project with no connection gets no card. A failure that gets no record stops the pass of
 * the rule, so the next pass starts with it.
 */
async function fileRepair(
  ctx: DeployCtx,
  project: string,
  group: readonly string[],
): Promise<void> {
  if (ctx.config.projects?.[project]?.connection === undefined) return;
  for (const failed of unfiled(ctx, group)) {
    const { exit, output } = failed.data;
    const commit = String(failed.data.commit);
    const facts = [`Commit: ${commit}`, `Exit code: ${exit}`, `Output: ${output}`];
    await fileOnce(
      { ...ctx, warn: (line) => recordError(ctx, project, null, "card", line) },
      project,
      {
        check: "deploy repair",
        event: "deploy.repair",
        card: {
          title: `Repair the staging deploy of ${project}: exit code ${exit} at commit ${commit}`,
          description: [
            "## Goal",
            "",
            `Make the staging command of project ${project} end with exit code 0.`,
            "",
            `The command failed ${ATTEMPTS} times at the same commit.`,
            ...facts,
          ].join("\n"),
          kind: "bug",
          priority: "urgent",
        },
        data: { commit },
        comment: {
          body: ["The staging command failed at a later commit.", ...facts].join("\n"),
          mark: `Commit: ${commit}`,
        },
      },
    );
    if (!ctx.store.eventExists("deploy.repair", { project, commit })) return;
  }
}

/** True when HQ passes the resource gate for a release run; else the run waits for a later pass. */
function releaseDiskAllows(ctx: DeployCtx, project: string): boolean {
  return gateJob(ctx, { kind: "release", card: project, machines: [HQ_MACHINE] });
}

/** Why a landed card does not make a head due. */
type NotWaiting = "no-post-deploy" | "verdict" | "deployed";

/** The decision of the release rule for one head commit. */
export type Due = {
  readonly due: boolean;
  /** Why it is due; null when it is not. */
  readonly reason: "commit-count" | "card-waits" | null;
  readonly count: number | null;
  readonly threshold: number;
  readonly since: string | null;
  /** The ids of the landed cards that wait on a deploy under the head. */
  readonly waiting: readonly string[];
  /** The landed cards under the head that are not Done and do not wait. */
  readonly notWaiting: readonly { readonly card: string; readonly reason: NotWaiting }[];
};

/** What the due rule reads: the store and the two git seams. */
export type DueCtx = Pick<TickCtx, "store" | "calls"> & {
  readonly seams: Pick<
    TickSeams,
    "commitsAfter" | "descends" | "reachable" | "deployed" | "installedVersion"
  >;
};

/** The commits that a project of the group deployed with a successful result, newest first. */
function deployedCommits(ctx: DueCtx, group: readonly string[]): string[] {
  const found: string[] = [];
  for (const project of group)
    ctx.store.eachEventNewestFirst("deploy.result", { project }, (e) => {
      if (e.data.exit === 0 && typeof e.data.commit === "string" && !found.includes(e.data.commit))
        found.push(e.data.commit);
      return true;
    });
  return found;
}

/** Whether `commit` is an ancestor of `at`; false when the repo does not know either. */
type Holds = (commit: string, at: string) => Promise<boolean>;

/**
 * The ancestry answers of one pass over the cards. With the `reachable` seam, each head is read
 * once (one git call) and each commit is a set lookup; without it, one `descends` call each.
 */
function ancestryOf(ctx: DueCtx, repo: string): Holds {
  const { reachable, descends } = ctx.seams;
  if (reachable === undefined)
    return async (commit, at) => (await descends?.(repo, commit, at)) === true;
  const sets = new Map<string, Promise<ReadonlySet<string> | null>>();
  return async (commit, at) => {
    let set = sets.get(at);
    if (set === undefined) {
      set = reachable(repo, at);
      sets.set(at, set);
    }
    return (await set)?.has(commit) ?? false;
  };
}

/** How a project's repo says a commit is deployed. */
type DeployedBy =
  | { readonly by: "results"; readonly commits: readonly string[] }
  | { readonly by: "installed"; readonly version: string | null };

/** Whether the deploy of `commit` is shown: by the installed tag, or by the successful deploy results. */
async function isDeployed(
  ctx: DueCtx,
  repo: string,
  commit: string,
  how: DeployedBy,
  holds: Holds,
): Promise<boolean> {
  if (how.by === "installed") {
    // An unreadable version or a failed read is no "deployed".
    if (how.version === null) return false;
    const got = await ctx.seams.deployed?.(repo, commit, how.version).catch(() => null);
    return got?.shown === "yes";
  }
  for (const at of how.commits) if (await holds(commit, at)) return true;
  return false;
}

/** Why a landed card under the head does not wait on a deploy; null when it waits. */
async function notWaitingReason(
  ctx: DueCtx,
  card: string,
  repo: string,
  commit: string,
  how: DeployedBy,
  holds: Holds,
): Promise<NotWaiting | null> {
  const verdict = ctx.store.getPmvVerdict(card, commit)?.verdict;
  const judged = verdict === "PASS" || verdict === "FAIL";
  // The installed tag is the deploy fact: a card that has a verdict is listed by it, as before a deploy.
  if (how.by === "installed" && judged) return "verdict";
  if (await isDeployed(ctx, repo, commit, how, holds)) return "deployed";
  if (judged) return "verdict";
  const deferred = ctx.store
    .landedEventsOfKind(card, "verify.waits")
    .some((e) => e.data.commit === commit);
  const postDeploy = hasPostDeploy(cardRecords(ctx.store, card));
  return postDeploy || deferred ? null : "no-post-deploy";
}

/**
 * Sorts the landed cards of `repo` that `head` holds: a card waits on a
 * deploy when it has a `[post-deploy]` criterion or a `verify.waits` event for its landing
 * commit, has no PASS or FAIL verdict for it, and no successful deploy holds it. `merge_time`
 * is not read.
 */
async function classifyCards(
  ctx: DueCtx,
  group: readonly string[],
  repo: string,
  head: string,
): Promise<{ waiting: string[]; notWaiting: { card: string; reason: NotWaiting }[] }> {
  const env = repoEnvironment(repo);
  const how: DeployedBy =
    env.ok && env.value !== undefined && isInstalledEnvironment(env.value)
      ? {
          by: "installed",
          version: await installedVersionOnce(ctx).catch(() => null),
        }
      : { by: "results", commits: deployedCommits(ctx, group) };
  const holds = ancestryOf(ctx, repo);
  const waiting: string[] = [];
  const notWaiting: { card: string; reason: NotWaiting }[] = [];
  for (const row of ctx.store.listCards()) {
    const commit = landedIn(ctx, row, repo);
    if (typeof commit !== "string") continue;
    if (!(await holds(commit, head))) continue;
    const reason = await notWaitingReason(ctx, row.card_id, repo, commit, how, holds);
    if (reason === null) waiting.push(row.card_id);
    else notWaiting.push({ card: row.card_id, reason });
  }
  return { waiting, notWaiting };
}

/**
 * The release rule for `head`: due when `threshold` commits follow the last commit with a
 * deploy result of a project of the group (all of them when none has one), or a landed card waits on a deploy. The count
 * is checked first, so at the count the reason is `commit-count`. A count that cannot be made
 * is not due by count. It reads only.
 */
export async function dueDecision(
  ctx: DueCtx,
  project: string,
  deploy: { repo: string; afterCommits: number; group?: readonly string[] },
  head: string,
): Promise<Due> {
  const group = deploy.group ?? [project];
  let newest: EventRow | null = null;
  for (const p of group) {
    const e = ctx.store.eventWhere("deploy.result", { project: p }, "newest");
    if (e !== null && (newest === null || e.id > newest.id)) newest = e;
  }
  const sinceRaw = newest?.data.commit;
  const since = typeof sinceRaw === "string" ? sinceRaw : null;
  const counted = await ctx.seams.commitsAfter?.(deploy.repo, head, since);
  const count = typeof counted === "number" ? counted : null;
  const cards = await classifyCards(ctx, group, deploy.repo, head);
  const byCount = count !== null && count >= deploy.afterCommits;
  const byCard = cards.waiting.length > 0;
  return {
    due: byCount || byCard,
    reason: byCount ? "commit-count" : byCard ? "card-waits" : null,
    count,
    threshold: deploy.afterCommits,
    since,
    ...cards,
  };
}

/** Claims the first run of the head commit, when it has no launch yet and a stored PASS. */
async function claimHead(
  ctx: DeployCtx,
  project: string,
  deploy: { repo: string; branch: string; afterCommits?: number | undefined },
  group: readonly string[],
  flags: FlagWritten[],
): Promise<DeployRun | null> {
  const part = <T>(name: string, body: () => Promise<T> | T) =>
    timed(ctx, `runStagingDeploys.${name}`, project, body);
  const head = await part("head", async () => {
    const found = (await ctx.seams.head?.(deploy.repo, deploy.branch)) ?? null;
    if (found === null) return null;
    const launched = group.some((p) =>
      ctx.store.eventExists("deploy.launch", { project: p, commit: found.commit }),
    );
    return launched ? null : found;
  });
  if (head === null) return null;
  let why: Record<string, unknown> | undefined;
  if (deploy.afterCommits !== undefined) {
    const afterCommits = deploy.afterCommits;
    const due = await part("due", async () => {
      const d = await dueDecision(
        ctx,
        project,
        { repo: deploy.repo, afterCommits, group },
        head.commit,
      );
      if (!d.due) {
        // One transaction: two poll processes that both found no event write only one.
        ctx.store.atomicallyNow(() => {
          if (ctx.store.eventExists("deploy.not-due", { project, commit: head.commit })) return;
          ctx.store.appendEvent("deploy.not-due", {
            project,
            commit: head.commit,
            count: d.count,
            threshold: d.threshold,
            since: d.since,
            cards: d.notWaiting.map((c) => ({ ...c })),
          });
        });
        return null;
      }
      return { reason: d.reason, cards: d.waiting };
    });
    if (due === null) return null;
    why = due;
  }
  const passed = await part("tree-check", () => {
    if (ctx.store.hasFullPassOfTree(head.tree)) return true;
    flagUnverified(ctx, project, head.commit, flags);
    return false;
  });
  if (!passed) return null;
  if (!(await part("disk", () => releaseDiskAllows(ctx, project)))) return null;
  return part("claim", () => ctx.store.claimDeploy(project, head.commit, 1, undefined, why, group));
}

/** Starts the next run of the project, when one is due. */
async function runNext(
  ctx: DeployCtx,
  project: string,
  deploy: { repo: string; branch: string; afterCommits?: number | undefined },
  group: readonly string[],
  flags: FlagWritten[],
): Promise<void> {
  const part = <T>(name: string, body: () => Promise<T> | T) =>
    timed(ctx, `runStagingDeploys.${name}`, project, body);
  const next = await part("last-run", () => {
    // An open run of any project of the group holds back the others.
    let open = false;
    for (const p of group) {
      const mine = lastRun(ctx, p);
      if (mine === null || mine.exit !== null) continue;
      open = true;
      // A run that is older than any run can be has died; its result frees the group.
      if (ctx.life.clock.now() - mine.at >= lostAfterMs(ctx.env))
        fail(ctx, mine.run, "the deploy run was lost");
    }
    if (open) return { open: true, retry: null };
    const last = lastGroupRun(ctx, group);
    // A failed run gets one more run of the same commit before a later head gets its first. A
    // deferred run gets another run, however often it was deferred.
    const again =
      last !== null &&
      last.exit !== 0 &&
      (last.exit === DEPLOY_DEFERRED_EXIT || failedRuns(ctx, group, last.run.commit) < ATTEMPTS);
    return { open: false, retry: again ? last.run : null };
  });
  if (next.open) return;
  const retry = next.retry;
  let run: DeployRun | null;
  if (retry !== null) {
    if (!(await part("disk", () => releaseDiskAllows(ctx, project)))) return;
    run = await part("claim", () =>
      ctx.store.claimDeploy(project, retry.commit, retry.attempt + 1, undefined, undefined, group),
    );
  } else run = await claimHead(ctx, project, deploy, group, flags);
  if (run === null) return;
  const started = run;
  await part("start", async () => {
    const error = await start(ctx, deploy.repo, deploy.branch, started);
    if (error !== null) fail(ctx, started, error);
  });
}

/**
 * Rule: runs the repo's `release.staging_command` once for each landed head commit, on HQ
 * only, when `release.mode` is `auto` or `merge`. A project has one run at a time. The head
 * commit of the default branch gets a run when it has no launch yet and a full-stage
 * verification passed on its tree. Projects that share one repo path and branch share the
 * deploy (see `deployGroup`): a launch, an open run, a result or a failure of any of them counts
 * for all, and the first project of the pass that finds the head due makes the claim. The tick claims the run with one atomic `deploy.launch`,
 * clones the commit, and starts `devd deploy-exec` outside the tick; that process reads the
 * command from the repo config, runs it and appends `deploy.result`. A head commit with no
 * stored PASS gets one flag and no run. A run that ends with a non-zero exit gets one more run
 * of the same commit; when that fails too, the project gets one urgent repair card. A run that
 * ends with exit 75 (the release lock stayed held) is a deferral: it counts as no failure and
 * runs again on a later tick. With `release.after_commits` set, the head commit also needs
 * that many commits after the last commit with a deploy result, or a landed card that waits on
 * a deploy (see `dueDecision`). A head that is not due gets one `deploy.not-due` event.
 */
export async function runStagingDeploys(
  ctx: DeployCtx,
  project: string,
  flags: FlagWritten[],
): Promise<void> {
  // HQ only: a worker's tick runs no deploy.
  if (ctx.config.hq !== undefined) return;
  // Its own time and read share: the steps before it cannot starve it.
  if (ctx.calls === undefined) return deploySteps(ctx, project, flags);
  await ctx.calls.withOwnShare(TICK_DEPLOY_MS, TICK_DEPLOY_READS, () =>
    deploySteps(ctx, project, flags),
  );
}

async function deploySteps(ctx: DeployCtx, project: string, flags: FlagWritten[]): Promise<void> {
  const part = <T>(name: string, body: () => Promise<T> | T) =>
    timed(ctx, `runStagingDeploys.${name}`, project, body);
  const deploy = await part("setup", () => {
    // Old run directories go whatever the project's release mode is now.
    try {
      pruneDeployDirs(ctx, ctx.env, project);
    } catch (e) {
      recordError(ctx, project, null, "row", e);
    }
    return deployOf(ctx.config, project);
  });
  if (deploy === null) return;
  const group = deployGroup(ctx.config, project);
  await runNext(ctx, project, deploy, group, flags);
  await part("repair", () => fileRepair(ctx, project, group));
}
