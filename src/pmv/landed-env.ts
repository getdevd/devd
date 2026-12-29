import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type Config,
  describeConfigError,
  isInstalledEnvironment,
  loadRepoConfig,
  type PmvEnvironment,
  repoConfigPath,
  versionUrl,
} from "../core/config.ts";
import { verifierRepository } from "../core/repositories.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";
import { mainCheckout } from "../sessions/worktree.ts";
import { type HttpGet, webVersion } from "./web-version.ts";

/**
 * The repo's `pmv_environment`, if any. The repo config is found as a card worktree finds it:
 * from the main checkout. A missing file means none; a file that does not parse is an error.
 */
export function repoEnvironment(cwd: string): Result<PmvEnvironment | undefined, string> {
  const root = mainCheckout(cwd);
  const path = repoConfigPath(root.ok ? root.value : cwd, root.ok ? join(root.value, ".git") : "");
  const repo = loadRepoConfig(path);
  // Only a missing file means none: a folder that cannot be read is an error, not "no environment".
  if (!repo.ok && repo.error.kind === "missing") return ok(undefined);
  return repo.ok ? ok(repo.value.pmv_environment) : err(describeConfigError(repo.error));
}

/**
 * True when the repo config read now shows no `pmv_environment` for the card's landing repo. An
 * unreadable config, or a card with no known repo, is false: the card waits for its deploy.
 */
export function noEnvironmentNow(
  config: Pick<Config, "projects">,
  store: Pick<Store, "newestLanding" | "newestEngineerSession" | "mergedLandings">,
  card: string,
): boolean {
  try {
    const repo =
      verifierRepository(config, store, card, store.newestLanding(card)) ??
      store.mergedLandings().find((l) => l.card_id === card)?.repo;
    if (repo === undefined || repo === null) return false;
    const environment = repoEnvironment(repo);
    return environment.ok && environment.value === undefined;
  } catch {
    return false;
  }
}

/** The `capabilities` of the repo config of `cwd`, found as `repoEnvironment` finds it: name to check command. */
export function repoCapabilities(cwd: string): Readonly<Record<string, string>> {
  const root = mainCheckout(cwd);
  const path = repoConfigPath(root.ok ? root.value : cwd, root.ok ? join(root.value, ".git") : "");
  if (!existsSync(path)) return {};
  const repo = loadRepoConfig(path);
  if (!repo.ok) return {};
  return Object.fromEntries(
    Object.entries(repo.value.capabilities ?? {}).map(([name, c]) => [name, c.check]),
  );
}

/** What an environment shows of a landed commit. */
export type Shown = "yes" | "no" | "unknown";

/**
 * Whether the tag of an installed version holds a commit. `yes` and `no` name the peeled commit
 * of the tag; `unknown` names why the repo could not say.
 */
export type Deployment =
  | { readonly shown: "yes" | "no"; readonly tagCommit: string }
  | { readonly shown: "unknown"; readonly reason: string };

/** The one check of "is `commit` deployed" for an installed environment: see `hqCommitDeployed`. */
export type CommitDeployed = (repo: string, commit: string, version: string) => Promise<Deployment>;

/** The reads an environment check makes; a test replaces them. */
export type EnvironmentReads = {
  /** The deploy check of an installed environment; when absent, `inTag` answers. */
  readonly deployed?: CommitDeployed;
  /** The commits of `commits` that the tag `v<version>` of the repo holds; null when it has no such tag. */
  readonly inTag: (
    repo: string,
    version: string,
    commits: readonly string[],
  ) => Promise<readonly string[] | null>;
  readonly get: HttpGet;
  /**
   * True when `commit` is an ancestor of `deployed` (a commit id or a prefix of one). False when
   * it is not; null when the repo cannot say, for example when it lacks `deployed`.
   */
  readonly descends?: (repo: string, commit: string, deployed: string) => Promise<boolean | null>;
};

/**
 * Whether the landed environment shows `commit`. A web environment shows it when its version
 * page names it or a descendant of it; one that declares `no_version_page` counts as shown. The devd
 * installed on HQ shows it when the tag of the installed version holds it. No environment, and a
 * web one with no version page, cannot say: the answer is "unknown".
 */
export async function environmentShows(
  env: PmvEnvironment | undefined,
  at: { readonly repo: string; readonly commit: string; readonly version: string },
  reads: EnvironmentReads,
): Promise<Shown> {
  if (env === undefined) return "unknown";
  if (isInstalledEnvironment(env)) {
    try {
      if (reads.deployed !== undefined)
        return (await reads.deployed(at.repo, at.commit, at.version)).shown;
      const held = await reads.inTag(at.repo, at.version, [at.commit]);
      // No tag, even after the fetch, says nothing about the commit.
      if (held === null) return "unknown";
      return held.includes(at.commit) ? "yes" : "no";
    } catch {
      return "unknown";
    }
  }
  return webShows(env, at, reads);
}

/** A web environment, or one of its surfaces: what a version page read needs. */
type WebTarget = {
  readonly name: string;
  readonly base_url: string;
  readonly version_path?: string | undefined;
  readonly no_version_page?: true | undefined;
};

/** One read of a version page: the answer, where it was read, and what the page said. */
export type SurfaceRead = {
  readonly name: string;
  readonly base_url: string;
  /** The version URL; null when the surface has none. */
  readonly url: string | null;
  readonly shown: Shown;
  /** The first line the page served; null when it served none. */
  readonly line: string | null;
  /** Why the read could not say; null when it said. */
  readonly why: string | null;
};

/**
 * The surfaces a landing needs, main surface first. Each `surfaces` entry with a glob that
 * matches a changed path is needed. So is the main surface when a changed path matches no entry,
 * or when there is no changed path.
 */
export function neededSurfaces(
  env: Exclude<PmvEnvironment, { installed: true }>,
  changed: readonly string[],
): WebTarget[] {
  const entries = env.surfaces ?? [];
  const globs = entries.map((e) => e.paths.map((g) => new Bun.Glob(g)));
  const owned = (path: string) => globs.map((gs) => gs.some((g) => g.match(path)));
  const hits = changed.map(owned);
  const main = changed.length === 0 || hits.some((h) => !h.includes(true));
  return [...(main ? [env] : []), ...entries.filter((_, i) => hits.some((h) => h[i] === true))];
}

/**
 * Reads each surface the landing needs. `changed` is the landed files; undefined when the
 * environment has no `surfaces`, which needs only the main surface and reads no files.
 */
export async function readSurfaces(
  env: Exclude<PmvEnvironment, { installed: true }>,
  at: { readonly repo: string; readonly commit: string },
  reads: EnvironmentReads,
  changed: readonly string[] | undefined,
): Promise<SurfaceRead[]> {
  const targets = changed === undefined ? [env] : neededSurfaces(env, changed);
  const out: SurfaceRead[] = [];
  for (const t of targets) out.push(await webRead(t, at, reads));
  return out;
}

/** What a web environment's version page shows of the landed commit. */
async function webShows(
  env: WebTarget,
  at: { readonly repo: string; readonly commit: string },
  reads: EnvironmentReads,
): Promise<Shown> {
  return (await webRead(env, at, reads)).shown;
}

async function webRead(
  env: WebTarget,
  at: { readonly repo: string; readonly commit: string },
  reads: EnvironmentReads,
): Promise<SurfaceRead> {
  const read = (shown: Shown, line: string | null, why: string | null, url: string | null) => ({
    name: env.name,
    base_url: env.base_url,
    url,
    shown,
    line,
    why,
  });
  if (env.no_version_page === true) return read("yes", null, null, null);
  const url = versionUrl(env);
  if (url === null) return read("unknown", null, `${env.name} has no version_path`, null);
  const fact = await webVersion(reads.get, url, at.commit);
  if (fact.kind === "at") return read("yes", null, null, url);
  if (fact.kind === "unknown") return read("unknown", null, fact.why, url);
  // An older page names another commit: staging may still run a descendant of the landing.
  const sha = /\b[0-9a-f]{7,64}\b/i.exec(fact.line)?.[0];
  if (sha === undefined || reads.descends === undefined) return read("no", fact.line, null, url);
  try {
    const held = await reads.descends(at.repo, at.commit, sha);
    if (held === null) return read("unknown", fact.line, `the repo lacks ${sha}`, url);
    return read(held ? "yes" : "no", fact.line, null, url);
  } catch (e) {
    return read("unknown", fact.line, e instanceof Error ? e.message : String(e), url);
  }
}
