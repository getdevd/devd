import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  loadRepoConfig,
  repoConfigPath,
} from "../core/config.ts";
import { describeRunError, type RunDeps, run } from "../core/run.ts";
import { describeCardError, selectProject } from "../trackers/cards.ts";
import {
  type BrokenTools,
  lingerCheck,
  type MachineDeps,
  type Presence,
  type Tool,
  toolReport,
  toolsNeededOf,
} from "./machine.ts";
import { writeTargetedDefaults } from "./setup.ts";
import { bunVersionFailures, devdBinaryFailures, type PreflightFailure } from "./versions.ts";

export type { PreflightFailure };

/** Check the exact project used by commands on this machine. */
export function configuredProjectFailures(config: Config, project: string): PreflightFailure[] {
  const selected = selectProject(config, project);
  if (!selected.ok)
    return [
      {
        check: "project",
        detail: describeCardError(selected.error),
        fix: "configure the project in this worker's ~/.devd/config.json",
      },
    ];
  const entry = config.projects?.[selected.value];
  if (entry?.connection === undefined || config.connections?.[entry.connection] !== undefined)
    return [];
  return [
    {
      check: "connection",
      detail: `no connection named ${JSON.stringify(entry.connection)}`,
      fix: "configure the project's connection on this worker",
    },
  ];
}

/** Logical cores for one suggested Engineer slot. Doctor uses it for the suggestion only. */
export const MIN_ENGINEER_CORES = 4;

/** GiB of memory for one suggested Engineer slot. Doctor uses it for the suggestion only. */
export const MEMORY_GIB_PER_SLOT = 4;

/** The detail of the login check's failure; a resume that sees it in a start error tries the next host. */
export const NO_LOGIN_DETAIL = "no claude.ai login";

/** The names of the failed checks in a refusal text: one per line, indented two spaces, `  <check>: <detail>`. */
const failedChecks = (text: string): (string | undefined)[] =>
  [...text.matchAll(/^ {2}(\S+): /gm)].map((m) => m[1]);

/** True when a refusal text lists `claude-login` as its only failed check. */
export function onlyNoLogin(text: string): boolean {
  const checks = failedChecks(text);
  return checks.length === 1 && checks[0] === "claude-login" && text.includes(NO_LOGIN_DETAIL);
}

/** True when a refusal text lists `claude-login` among its failed checks, whatever else failed. */
export function lacksLogin(text: string): boolean {
  return failedChecks(text).includes("claude-login") && text.includes(NO_LOGIN_DETAIL);
}

/** The run deps; `gitCmd` names the git executable (tests point it at a missing one). */
type GitDeps = RunDeps & {
  readonly gitCmd?: string;
  /** The environment git runs in; default: this process's. */
  readonly env?: Readonly<Record<string, string | undefined>>;
};

function childEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined),
  );
}

const GIT_MS = 60_000;

/** git could not be started: reported as a failure, so the other checks still run. */
class GitUnavailable extends Error {}

async function git(dir: string, args: readonly string[], deps: GitDeps): Promise<string | null> {
  const res = await run(
    {
      cmd: deps.gitCmd ?? "git",
      args: ["-C", dir, ...args],
      purpose: `preflight: git ${args[0]}`,
      timeoutMs: GIT_MS,
      env: childEnv(deps.env),
    },
    deps,
  );
  if (!res.ok) throw new GitUnavailable(describeRunError(res.error));
  return res.value.exitCode === 0 && !res.value.timedOut ? res.value.stdout.trim() : null;
}

/** The absolute git common directory of `dir`, symlinks resolved, or null outside a repo. */
async function commonDir(dir: string, deps: GitDeps): Promise<string | null> {
  const out = await git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], deps);
  return out === null ? null : realpathSync(out);
}

/**
 * Checks 1 and 2 for one project: the repo is a git repo with its default branch, and the
 * primary checkout's repo config parses. Doctor runs these for each project too.
 */
export async function projectFailures(
  repo: string,
  deps: GitDeps,
  siblingRepos: readonly string[] = [],
): Promise<PreflightFailure[]> {
  try {
    return await checkProject(repo, deps, siblingRepos);
  } catch (e) {
    if (!(e instanceof GitUnavailable)) throw e;
    return [{ check: "repo", detail: `cannot check ${repo}: ${e.message}`, fix: "install git" }];
  }
}

/** Apply the existing repository setup once, then recheck the same repository. */
export async function projectFailuresWithSetup(
  repo: string,
  deps: GitDeps,
  siblingRepos: readonly string[] = [],
): Promise<PreflightFailure[]> {
  const before = await projectFailures(repo, deps, siblingRepos);
  if (before.length > 0) return before;
  try {
    const common = await commonDir(repo, deps);
    if (common === null) return await projectFailures(repo, deps);
    const path = repoConfigPath(realpathSync(repo), common);
    if (!writeTargetedDefaults(path, realpathSync(repo))) return before;
    const after = await projectFailures(repo, deps);
    if (after.length > 0) return after;
    const config = loadRepoConfig(path);
    if (
      !config.ok ||
      config.value.verify?.targeted_cmd === undefined ||
      config.value.verify.test_globs === undefined
    )
      return [
        {
          check: "setup",
          detail: "repository verification defaults did not survive the recheck",
          fix: "check the repository config and run devd setup",
        },
      ];
    return [];
  } catch {
    return [
      {
        check: "setup",
        detail: "could not apply repository verification defaults",
        fix: "check access to the repository config and run devd setup",
      },
    ];
  }
}

/** The first sibling clone whose repo config loads: the file to copy into a clone with none. */
async function siblingConfigPath(
  siblings: readonly string[],
  deps: GitDeps,
): Promise<string | null> {
  for (const sibling of siblings) {
    if (!existsSync(sibling)) continue;
    const common = await commonDir(sibling, deps);
    if (common === null) continue;
    const path = repoConfigPath(realpathSync(sibling), common);
    if (existsSync(path) && loadRepoConfig(path).ok) return path;
  }
  return null;
}

async function checkProject(
  repo: string,
  deps: GitDeps,
  siblingRepos: readonly string[],
): Promise<PreflightFailure[]> {
  if (!existsSync(repo))
    return [
      {
        check: "repo",
        detail: `the project's repo ${repo} does not exist`,
        fix: `clone the repo to ${repo}, or set the project's repo in ~/.devd/config.json`,
      },
    ];
  const common = await commonDir(repo, deps);
  if (common === null)
    return [
      {
        check: "repo",
        detail: `${repo} is not a git repo`,
        fix: `git init ${repo}, or set the project's repo to a git checkout`,
      },
    ];
  const root = dirname(common);
  const path = repoConfigPath(realpathSync(repo), common);
  if (!existsSync(path)) {
    const sibling = await siblingConfigPath(siblingRepos, deps);
    return [
      {
        check: "config",
        detail: `the repo config ${path} does not exist`,
        fix:
          sibling === null
            ? `create ${path} with lint, test and test_report (kept out of git)`
            : `copy ${sibling} to ${path}`,
      },
    ];
  }
  const config = loadRepoConfig(path);
  if (!config.ok)
    return [
      {
        check: "config",
        detail: describeConfigError(config.error),
        fix: `correct ${path}`,
      },
    ];
  const branch = config.value.default_branch;
  for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`])
    if ((await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], deps)) !== null)
      return [];
  return [
    {
      check: "repo",
      detail: `${repo} has no default branch ${branch}`,
      fix: `create the branch ${branch} in ${repo}, or set default_branch in ${path}`,
    },
  ];
}

/**
 * The bun check of one project: `.bun-version` at the root of the checkout the repo names against the bun a
 * session gets. Nothing when the repo is missing or not a git repo: `projectFailures`
 * reports that. Doctor runs this for each project too.
 */
export async function bunFailures(
  repo: string,
  deps: MachineDeps & { readonly gitCmd?: string },
): Promise<PreflightFailure[]> {
  try {
    if (!existsSync(repo)) return [];
    const common = await commonDir(repo, deps);
    if (common === null) return [];
    // The checkout `repo` names: a linked worktree has its own .bun-version.
    const top = await git(repo, ["rev-parse", "--show-toplevel"], deps);
    return await bunVersionFailures(top === null ? dirname(common) : realpathSync(top), deps);
  } catch (e) {
    if (e instanceof GitUnavailable) return [];
    throw e;
  }
}

/** One failure for each required tool that is missing or broken. Doctor uses it too. */
export function toolFailures(
  tools: Readonly<Record<Tool, Presence>>,
  required: readonly Tool[],
  broken: BrokenTools = {},
): PreflightFailure[] {
  return required
    .filter((t) => tools[t] !== "found")
    .map((t) =>
      tools[t] === "broken"
        ? {
            check: `tool:${t}`,
            detail: `${t} is broken: ${broken[t] ?? `${t} --version failed`}`,
            fix: `repair or reinstall ${t}`,
          }
        : { check: `tool:${t}`, detail: `${t} is missing`, fix: `install ${t}` },
    );
}

/** The tool check alone: a start with no project repo runs it. Records a broken tool when the deps hold a store. */
export async function toolChecks(deps: MachineDeps): Promise<PreflightFailure[]> {
  const { tools, broken } = await toolReport(deps, false);
  deps.onToolReport?.(tools, broken);
  const loaded = loadConfig(join(devdHome(deps.env), "config.json"));
  const required = toolsNeededOf(loaded.ok ? loaded.value : {}, deps.env, deps.clock);
  return toolFailures(
    tools,
    required.filter((t) => t !== "claude"),
    broken,
  );
}

/** Failures of the tool, login and linger checks that `devd doctor` runs too. */
async function machineFailures(deps: MachineDeps, codex: boolean): Promise<PreflightFailure[]> {
  const { tools, loggedIn, broken } = await toolReport(deps, !codex);
  deps.onToolReport?.(tools, broken);
  const loaded = loadConfig(join(devdHome(deps.env), "config.json"));
  const required = toolsNeededOf(loaded.ok ? loaded.value : {}, deps.env, deps.clock);
  const failures = toolFailures(
    tools,
    codex ? required.filter((tool) => tool !== "claude") : required,
    broken,
  );
  if (tools.claude === "found" && !loggedIn)
    failures.push({
      check: "claude-login",
      detail: NO_LOGIN_DETAIL,
      fix: "claude auth login",
    });
  const linger = await lingerCheck(deps);
  if (linger.state === "fail")
    failures.push({
      check: "linger",
      detail: `${linger.detail}: the user manager stops when the login ends`,
      fix: `loginctl enable-linger ${linger.user}`,
    });
  return failures;
}

/** Fails when an Engineer's machine has fewer cores than the project's minimum. */
function coreFailures(
  role: string | undefined,
  minCores: number,
  deps: MachineDeps,
): PreflightFailure[] {
  if (role !== "engineer" || deps.probe.cores >= minCores) return [];
  return [
    {
      check: "cores",
      detail: `this machine has ${deps.probe.cores} logical cores, and this project's Engineer needs ${minCores} (min_engineer_cores)`,
      fix: `run the Engineer on a machine with ${minCores} or more logical cores`,
    },
  ];
}

/** GiB that must be free on the filesystem of the devd home before a session starts. */
export const MIN_FREE_DISK_GIB = 2;

/** Fails when the filesystem of the devd home has too little free space, or it cannot be read. */
function diskFailures(deps: MachineDeps): PreflightFailure[] {
  const home = devdHome(deps.env);
  let free: number | null;
  try {
    free = deps.probe.freeDiskBytes(home);
  } catch {
    free = null;
  }
  if (free === null || !Number.isFinite(free) || free < 0)
    return [
      {
        check: "disk",
        detail: `the free space of the filesystem that holds ${home} could not be read`,
        fix: `check that ${home} exists and can be read`,
      },
    ];
  const gib = free / 2 ** 30;
  if (gib >= MIN_FREE_DISK_GIB) return [];
  return [
    {
      check: "disk",
      detail: `the filesystem that holds ${home} has ${Math.floor(gib * 10) / 10} GiB free, and a session needs ${MIN_FREE_DISK_GIB} GiB`,
      fix: "free disk space on this machine, or run the session on another machine",
    },
  ];
}

/** The file in the devd home that keeps the credentials size seen at the last preflight. */
const CREDENTIALS_SIZE_FILE = "credentials-size";

/**
 * Flags a credentials file smaller than at the previous preflight on this machine: Claude
 * Code shrinks it at a failed token refresh. Only the size is read, never the content.
 */
function credentialsSizeFailures(deps: MachineDeps): PreflightFailure[] {
  let now: number | null;
  try {
    now = deps.probe.credentialsSize(deps.env.HOME ?? homedir());
  } catch {
    return [];
  }
  if (now === null) return [];
  const statePath = join(devdHome(deps.env), CREDENTIALS_SIZE_FILE);
  let before: number | null = null;
  try {
    const text = readFileSync(statePath, "utf8").trim();
    if (/^\d+$/.test(text)) before = Number(text);
  } catch {
    // No state file yet: no stored size.
  }
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, String(now));
  } catch (e) {
    deps.logger.log({
      kind: "message",
      level: "warn",
      text: `could not write ${statePath}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  if (before === null || before <= now) return [];
  return [
    {
      check: "credentials-size",
      detail: `the claude credentials file shrank from ${before} to ${now} bytes since the last preflight: the login is probably lost`,
      fix: "claude auth login",
    },
  ];
}

/**
 * Everything that must hold before a session starts, as a list of failures; empty when
 * the spawn may go on. `cwd` must be in the project's repo: the card worktree is made
 * from the repo `devd spawn` runs in.
 */
export async function preflight(
  repo: string,
  cwd: string,
  deps: MachineDeps & { readonly gitCmd?: string },
  role?: string,
  minCores = 1,
  siblingRepos: readonly string[] = [],
  runner?: "codex" | "claude",
): Promise<PreflightFailure[]> {
  const failures = await projectFailures(repo, deps, siblingRepos);
  if (!failures.some((f) => f.check === "repo")) {
    const there = await commonDir(repo, deps);
    const here = await commonDir(cwd, deps);
    if (there !== null && here !== there)
      failures.push({
        check: "cwd-repo",
        detail: `the project's repo is ${repo}, but devd spawn runs in ${cwd}, in ${here === null ? "no git repo" : `the repo ${dirname(here)}`}`,
        fix: `run devd spawn from inside ${repo}`,
      });
  }
  if (!failures.some((f) => f.check === "repo")) failures.push(...(await bunFailures(repo, deps)));
  failures.push(
    ...(await machineFailures(deps, runner === "codex")),
    ...(await devdBinaryFailures(deps)),
    ...coreFailures(role, minCores, deps),
    ...diskFailures(deps),
    ...(runner === "codex" ? [] : credentialsSizeFailures(deps)),
  );
  return failures;
}
