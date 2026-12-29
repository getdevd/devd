import { randomUUID } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { Config, ReviewerSlot, SpecEvidenceTarget } from "../core/config.ts";
import { loadConfig, projectTeams, teamOf } from "../core/config.ts";
import { trackerIdOf } from "../core/ids.ts";
import { normalizeRepoPath } from "../core/repositories.ts";
import { err, ok, type Result } from "../core/result.ts";
import { isEmRole } from "../core/role-rank.ts";
import { type RunDeps, run } from "../core/run.ts";
import {
  evidenceBinding,
  projectEvidence,
  requiresEvidenceMembership,
} from "../core/spec-evidence.ts";
import type { SpecEvidenceAttempt, Store } from "../core/store.ts";
import { describeChangeError } from "../gates/review/change.ts";
import { fetchedReviewHead, makeCheckout, type ReviewCheckout } from "../gates/review/checkout.ts";
import type { EvidenceRead } from "../gates/review/evidence.ts";
import { callerOf } from "../messages/address.ts";
import type { CliDeps } from "./deps.ts";
import { hqCallOf } from "./hq-call.ts";
import { confirmEvidenceProject } from "./review-spec-project.ts";
import { callerEnv } from "./session-project.ts";

export type EvidenceScope = {
  readonly project: string;
  readonly environment: string;
  readonly target: SpecEvidenceTarget;
  readonly binding: string;
};

export function writePrivateEvidenceFile(path: string, text: string): void {
  // A sibling stays on the target filesystem, including for an explicit output path.
  const file = join(dirname(path), `.devd-evidence-${randomUUID()}.tmp`);
  const descriptor = openSync(file, "wx", 0o600);
  try {
    try {
      writeFileSync(descriptor, text);
    } finally {
      closeSync(descriptor);
    }
    renameSync(file, path);
  } finally {
    rmSync(file, { force: true });
  }
}

export function saveEvidenceArtifact(
  home: string,
  attempt: SpecEvidenceAttempt,
  round: number,
  verdict: "PASS" | "FAIL",
  message: string,
  reads: readonly EvidenceRead[],
): string {
  const directory = join(home, "spec-evidence");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("the spec evidence directory must be owner-only");
  const path = join(directory, `${attempt.card}-${attempt.id}.json`);
  writePrivateEvidenceFile(
    path,
    `${JSON.stringify({ attempt, round, verdict, message, reads })}\n`,
  );
  return path;
}

export function hasSpecEvidence(config: Pick<Config, "projects">): boolean {
  return Object.values(config.projects ?? {}).some((p) => p.spec?.evidence !== undefined);
}

export function evidenceReviewer(config: Config): ReviewerSlot | undefined {
  const explicit = config.reviewers?.spec ?? config.reviewers?.default;
  const slot = explicit?.find(({ tool }) => tool === "claude");
  return slot === undefined ? undefined : { tool: slot.tool, model: slot.model ?? null };
}

function evidenceProjectForCaller(
  config: Config,
  deps: CliDeps,
  store: Store,
  card: string | undefined,
  requested: string | undefined,
): Result<{ project: string; deps: CliDeps }, string> {
  const caller = callerOf(callerEnv(deps.env), store);
  if (!caller.ok) return caller;
  const session = caller.value.kind === "session" ? store.getSession(caller.value.from) : null;
  if (
    caller.value.kind === "key" ||
    (session?.project == null && session?.role !== undefined && !isEmRole(session.role))
  )
    return err(
      "spec evidence requires an authenticated project session, manager or local operator",
    );
  const project = requested ?? session?.project;
  if (project == null)
    return err(
      `select the trusted project with --project <name>${card === undefined ? "" : ` for ${card}`}`,
    );
  if (!Object.hasOwn(config.projects ?? {}, project))
    return err(`no project named "${project}" in the config`);
  if (session?.project != null && session.project !== project)
    return err(`the current session is bound to project ${session.project}`);
  return ok({ project, deps: { ...deps, env: { ...deps.env, DEVD_ROLE: session?.role } } });
}

function scopeForEnvironment(
  config: Config,
  project: string,
  requested: string | undefined,
): Result<EvidenceScope | null, string> {
  const targets = projectEvidence(config, project);
  if (targets === undefined)
    return requested === undefined
      ? ok(null)
      : err(`project ${project} has no configured spec evidence`);
  const environments = Object.keys(targets);
  const environment = requested ?? (environments.length === 1 ? environments[0] : undefined);
  if (environment === undefined || !Object.hasOwn(targets, environment))
    return err(`select a configured --evidence-env for ${project}: ${environments.join(", ")}`);
  const target = targets[environment];
  if (target === undefined) return err("the selected evidence environment is unavailable");
  return ok({ project, environment, target, binding: evidenceBinding(target) });
}

/** Avoid an ambient folder or DEVD_PROJECT granting access to a different project's evidence. */
export async function bindSpecEvidence(
  config: Config,
  home: string,
  deps: CliDeps,
  store: Store,
  card: string | undefined,
  requested: {
    readonly project?: string | undefined;
    readonly environment?: string | undefined;
    readonly file: boolean;
  },
): Promise<Result<{ project: string; scope: EvidenceScope | null; deps: CliDeps } | null, string>> {
  if (!hasSpecEvidence(config)) {
    return requested.environment === undefined
      ? ok(null)
      : err("this host has no configured spec evidence");
  }
  const selected = evidenceProjectForCaller(config, deps, store, card, requested.project);
  if (!selected.ok) return selected;
  const { project, deps: authenticated } = selected.value;
  const scope = scopeForEnvironment(config, project, requested.environment);
  if (!scope.ok) return scope;
  if (scope.value !== null && (hqCallOf(deps) !== null || config.hq !== undefined))
    return err("run this review on the configured spec evidence host");
  if (card === undefined) {
    return scope.value === null && requested.file
      ? ok({ project, scope: null, deps: authenticated })
      : err("spec evidence requires a card");
  }
  const refused = await confirmDraftProject(config, home, authenticated, store, card, {
    project,
    legacyFile: scope.value === null && requested.file,
  });
  return refused === null ? ok({ project, scope: scope.value, deps: authenticated }) : err(refused);
}

async function confirmDraftProject(
  config: Config,
  home: string,
  deps: CliDeps,
  store: Store,
  card: string,
  request: { project: string; legacyFile: boolean },
): Promise<string | null> {
  const { project, legacyFile } = request;
  const previous = store.latestSpecEvidenceAttempt(card);
  const connection = config.projects?.[project]?.connection;
  const known = [
    store.trackerCardRow(trackerIdOf(card))?.connection,
    store.latestCardText(card)?.connection,
  ];
  const team = trackerIdOf(card).split("-")[0];
  const tracked =
    Object.values(config.connections ?? {}).some(
      (value) => teamOf(value)?.toUpperCase() === team,
    ) ||
    Object.keys(config.projects ?? {}).some((name) =>
      projectTeams(config, name).some((t) => t.toUpperCase() === team),
    );
  const knownTracker = known.some(
    (name) => name !== undefined && Object.hasOwn(config.connections ?? {}, name),
  );
  if (
    known.some(
      (name) =>
        name !== undefined && name !== connection && Object.hasOwn(config.connections ?? {}, name),
    )
  )
    return `the configured tracker connection for ${project} does not own ${card}`;
  if (connection === undefined) {
    return tracked || (previous !== null && previous.project !== project)
      ? `${card} needs its tracked project; use a separate card prefix for local drafts`
      : null;
  }
  if (legacyFile && previous === null && !tracked && !knownTracker) return null;
  const id = callerEnv(deps.env).DEVD_SESSION_ID;
  const session = id === undefined ? null : store.getSession(id);
  if (
    legacyFile &&
    previous === null &&
    !requiresEvidenceMembership(config, project) &&
    session?.project === project &&
    session.card_id === card
  )
    return null;
  return confirmEvidenceProject(config, card, deps, home, project);
}

/** True only while the active machine configuration still authorizes this binding. */
export function scopeIsCurrent(home: string, scope: EvidenceScope): boolean {
  return currentEvidenceConfig(home, scope) !== null;
}

export function currentEvidenceConfig(home: string, scope: EvidenceScope): Config | null {
  const loaded = loadConfig(join(home, "config.json"));
  if (!loaded.ok) return null;
  const targets = projectEvidence(loaded.value, scope.project);
  const target = targets?.[scope.environment];
  return target !== undefined && evidenceBinding(target) === scope.binding ? loaded.value : null;
}

export type PinnedSpecRepo = { readonly repo: string; readonly headCommit: string };
export type EvidenceCheckout = ReviewCheckout & {
  readonly primary: PinnedSpecRepo;
  readonly named: ReadonlyMap<string, PinnedSpecRepo>;
  readonly multiparts: boolean;
};

function absolutePath(path: string, env: CliDeps["env"]): string | null {
  return path.startsWith("~/") || isAbsolute(path)
    ? normalizeRepoPath(path, env.HOME ?? homedir())
    : null;
}

export function credentialPath(scope: EvidenceScope, env: CliDeps["env"]): string {
  return absolutePath(scope.target.credential_file, env) ?? scope.target.credential_file;
}

async function pinnedRepo(
  path: string,
  env: CliDeps["env"],
  deps: RunDeps,
): Promise<Result<PinnedSpecRepo, string>> {
  const at = absolutePath(path, env);
  if (at === null) return err("spec evidence requires an absolute or ~/ project repository");
  let repo: string;
  try {
    repo = realpathSync(at);
  } catch {
    return err("the configured spec evidence repository is not readable");
  }
  const head = await fetchedReviewHead(repo, deps);
  return head.ok ? ok({ repo, headCommit: head.value }) : err(head.error);
}

/**
 * A checkout of each repo of a project at origin's fetched head: the project repo and each entry
 * of its repos setting, in one temp directory (a parent with `<key>/` per repo when there are
 * several). Both spec review paths use it, so they read the same tree.
 */
async function pinnedCheckout(
  name: string,
  project: NonNullable<Config["projects"]>[string],
  env: CliDeps["env"],
  deps: RunDeps,
): Promise<Result<EvidenceCheckout, string>> {
  const pinned = new Map<string, Promise<Result<PinnedSpecRepo, string>>>();
  // A checkout that several repo keys name is fetched once.
  const pin = (path: string) => {
    const at = absolutePath(path, env) ?? path;
    let real = at;
    try {
      real = realpathSync(at);
    } catch {
      // An unreadable path is refused by pinnedRepo.
    }
    const known = pinned.get(real) ?? pinnedRepo(path, env, deps);
    pinned.set(real, known);
    return known;
  };
  const primary = await pin(project.repo);
  if (!primary.ok) return primary;
  const named = new Map<string, PinnedSpecRepo>([[name, primary.value]]);
  for (const [key, setting] of Object.entries(project.repos ?? {})) {
    const other = await pin(setting.path);
    if (!other.ok) return err(`repo ${key}: ${other.error}`);
    if (key === name && other.value.repo !== primary.value.repo)
      return err(`repo ${key} names a different checkout from the project's primary repo`);
    named.set(key, other.value.repo === primary.value.repo ? primary.value : other.value);
  }
  const parts = [...named].map(([key, pin]) => ({ key, ...pin }));
  const multiparts = parts.length > 1;
  if (multiparts && !/^[A-Za-z0-9_-]+$/.test(name))
    return err("the project name must be a path-safe repo key for a multi-repo evidence checkout");
  const source = await makeCheckout(
    primary.value.repo,
    { headCommit: primary.value.headCommit, ...(multiparts ? { parts } : {}) },
    deps,
    { sourceOnly: true },
  );
  if (!source.ok) return err(describeChangeError(source.error));
  return ok({ ...source.value, primary: primary.value, named, multiparts });
}

export async function evidenceCheckout(
  config: Config,
  scope: EvidenceScope,
  env: CliDeps["env"],
  deps: RunDeps,
): Promise<Result<EvidenceCheckout, string>> {
  const project = config.projects?.[scope.project];
  if (project === undefined) return err("the spec evidence project is unavailable");
  return pinnedCheckout(scope.project, project, env, deps);
}

/**
 * The checkout a spec reviewer without evidence reads: the card's project repos at origin's head,
 * or, with no known project, the git repo that holds `cwd`. A fetch or checkout failure is an
 * error; the caller's own tree is never the answer.
 */
export async function freshSpecCheckout(
  config: Config,
  project: string | undefined,
  cwd: string,
  env: CliDeps["env"],
  deps: RunDeps,
): Promise<Result<ReviewCheckout, string>> {
  const known = project === undefined ? undefined : config.projects?.[project];
  if (project !== undefined && known !== undefined)
    return pinnedCheckout(project, known, env, deps);
  const top = await run(
    {
      cmd: "git",
      args: ["-C", cwd, "rev-parse", "--show-toplevel"],
      purpose: "review: find the repo",
      timeoutMs: 60_000,
    },
    deps,
  );
  const repo = top.ok && top.value.exitCode === 0 ? top.value.stdout.trim() : "";
  if (repo === "") return err("the working directory is not inside a git repo");
  const head = await fetchedReviewHead(repo, deps);
  if (!head.ok) return err(head.error);
  const made = await makeCheckout(repo, { headCommit: head.value }, deps, { sourceOnly: true });
  return made.ok ? ok(made.value) : err(describeChangeError(made.error));
}
