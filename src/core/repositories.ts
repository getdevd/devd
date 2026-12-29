import { type Config, normalizeRepoPath } from "./config.ts";
import { err, ok, type Result } from "./result.ts";
import type { NewestLanding, Store } from "./store.ts";

export { normalizeRepoPath };

export type SelectedRepository = {
  path: string;
  key?: string;
  commands?: NonNullable<Config["projects"]>[string]["verification_commands"];
};

/** The current key of the entry that has `name` as its key or a former key; undefined when none. */
function currentRepoKey(
  repos: Record<string, { former_keys?: string[] | undefined }>,
  name: string,
): string | undefined {
  if (Object.hasOwn(repos, name)) return name;
  return Object.entries(repos).find(([, r]) => r.former_keys?.includes(name))?.[0];
}

/** A named-repo project never silently uses the TL checkout for an Engineer. */
export function selectRepository(
  config: Config,
  project: string,
  name?: string,
): Result<SelectedRepository, string> {
  const entry = config.projects?.[project];
  if (entry === undefined) return err(`no project named "${project}" in the config`);
  if (entry.repos === undefined)
    return name === undefined
      ? ok({ path: normalizeRepoPath(entry.repo), commands: entry.verification_commands })
      : err(`project ${project} has no named repositories`);
  if (name === undefined)
    return err(`project ${project} needs --repo (${Object.keys(entry.repos).join(", ")})`);
  const key = currentRepoKey(entry.repos, name);
  const selected = key === undefined ? undefined : entry.repos[key];
  return key === undefined || selected === undefined
    ? err(`no repository ${name} in project ${project}`)
    : ok({
        path: normalizeRepoPath(selected.path),
        key,
        commands: selected.verification_commands ?? entry.verification_commands,
      });
}

type NamedRepos = Record<string, { former_keys?: string[] | undefined }>;

/** The keys of the card text's `Repo: <key>` lines, in order; a key given twice counts once. */
export function repoLines(description: string): string[] {
  const found = new Set<string>();
  for (const line of description.split("\n")) {
    const m = /^\s*Repo:\s*(\S+)\s*$/.exec(line);
    if (m?.[1] !== undefined) found.add(m[1]);
  }
  return [...found];
}

/**
 * The keys of the card text's `Repo:` lines that the project does not list, in line order.
 * None when the project has no `repos`: it has no keys to compare. Reads the card text only.
 */
export function missingRepoKeys(config: Config, project: string, description: string): string[] {
  const repos = config.projects?.[project]?.repos;
  return repos === undefined
    ? []
    : repoLines(description).filter((k) => currentRepoKey(repos, k) === undefined);
}

/** What names a card's repos; `cardRepoKeys` gives the precedence. */
export type CardRepoSources = {
  /** The stored membership of the card (`Store.cardRepos`). */
  readonly stored: readonly string[];
  /** The `--repo` flags, in order. */
  readonly flags: readonly string[];
  /** The repo key of the card's newest Engineer session in this project. */
  readonly prior?: string | undefined;
  /** The keys of the card's `Repo:` lines (`repoLines`). */
  readonly lines: readonly string[];
  /** An explicit decision (`--override --reason`): the flags may leave out the card's known repos. */
  readonly override?: boolean | undefined;
};

/**
 * The keys by precedence: stored, flags, several `Repo:` lines, the prior session's, the
 * only named one, one `Repo:` line. A prior session keeps a card of one repo where its work is.
 */
function cardRepoKeys(named: NamedRepos, from: CardRepoSources): readonly string[] {
  if (from.stored.length > 0) return from.stored;
  if (from.flags.length > 0) return from.flags;
  if (from.lines.length > 1) return from.lines;
  if (from.prior !== undefined && currentRepoKey(named, from.prior) !== undefined)
    return [from.prior];
  const all = Object.keys(named);
  return all.length === 1 ? all : from.lines;
}

/**
 * The repos a card's Engineer works in; the first is the primary. Every spawn path uses this
 * one selection. A stored membership wins, and flags that differ from it are refused. A
 * project with one named repo needs no selection. A key that is not configured is refused.
 */
export function resolveCardRepos(
  config: Config,
  project: string,
  from: CardRepoSources,
): Result<SelectedRepository[], string> {
  const entry = config.projects?.[project];
  if (entry === undefined) return err(`no project named "${project}" in the config`);
  const { stored, flags } = from;
  if (new Set(flags).size !== flags.length) return err("--repo names a repository twice");
  const named = entry.repos;
  if (named === undefined) return one(selectRepository(config, project, flags[0] ?? stored[0]));
  if (stored.length > 0 && flags.length > 0 && flags.join("\n") !== stored.join("\n"))
    return err(
      `the card's repositories are ${stored.join(", ")}; --repo ${flags.join(", ")} differs`,
    );
  const dropped = droppedKeys(named, from);
  if (dropped !== null) return err(dropped);
  const keys = cardRepoKeys(named, from);
  // No key at all: the refusal of a project that needs --repo.
  if (keys.length === 0) return one(selectRepository(config, project));
  const repos: SelectedRepository[] = [];
  for (const key of keys) {
    const selected = selectRepository(config, project, key);
    if (!selected.ok) return selected;
    const same = repos.find((r) => r.path === selected.value.path);
    if (same !== undefined)
      return err(`repositories ${same.key} and ${key} of project ${project} are one clone`);
    repos.push(selected.value);
  }
  return ok(repos);
}

/**
 * The refusal of flags that leave out a repo devd already knows for the card: what the card
 * resolves to with no flags, from its `Repo:` lines or its prior session. Flags may add repos.
 * Null when the flags keep every known repo, or when there are no flags or an override.
 */
function droppedKeys(named: NamedRepos, from: CardRepoSources): string | null {
  if (from.flags.length === 0 || from.stored.length > 0 || from.override === true) return null;
  const current = (k: string) => currentRepoKey(named, k);
  const known = cardRepoKeys(named, { ...from, flags: [] }).filter((k) => current(k) !== undefined);
  const missing = known.filter((k) => !from.flags.some((f) => current(f) === current(k)));
  if (missing.length === 0) return null;
  return `the card's repositories are ${known.join(", ")}; --repo ${from.flags.join(", ")} leaves out ${missing.join(", ")}: omit --repo, add it, or move the card with --override --reason`;
}

function one(selected: Result<SelectedRepository, string>): Result<SelectedRepository[], string> {
  return selected.ok ? ok([selected.value]) : selected;
}

/** All configured checkouts, used for explicit checkout-to-project matching. */
export function projectRepositories(
  config: Config,
  project: string,
  home?: string,
): SelectedRepository[] {
  const entry = config.projects?.[project];
  if (entry === undefined) return [];
  if (entry.repos === undefined)
    return [{ path: normalizeRepoPath(entry.repo, home), commands: entry.verification_commands }];
  return Object.entries(entry.repos).map(([key, value]) => ({
    key,
    path: normalizeRepoPath(value.path, home),
    commands: value.verification_commands ?? entry.verification_commands,
  }));
}

export function repositoryKeyForPath(
  config: Config,
  project: string,
  path: string,
): string | undefined {
  return projectRepositories(config, project).find((repo) => repo.path === normalizeRepoPath(path))
    ?.key;
}

/** Read-only lifecycle checks must not substitute the TL anchor for an unassigned repository. */
export function repositoryPath(config: Config, project: string, key?: string): string | undefined {
  const selected = selectRepository(config, project, key);
  return selected.ok ? selected.value.path : undefined;
}

/** True when the project names the repo: as its `repo`, or as a `path` of its `repos`. */
export function projectNamesRepo(config: Config, project: string, repo: string): boolean {
  const entry = config.projects?.[project];
  if (entry === undefined) return false;
  const want = normalizeRepoPath(repo);
  return (
    normalizeRepoPath(entry.repo) === want ||
    Object.values(entry.repos ?? {}).some((r) => normalizeRepoPath(r.path) === want)
  );
}

/**
 * The project that serves a landing: the tick checks and hands off the landed card for it.
 * A project is a candidate when it names the landing's repo (`projectNamesRepo`).
 * One candidate serves. Of several, the project of the card's newest Engineer session serves
 * when it is a candidate. Null in every other case.
 */
function servingProject(
  config: Pick<Config, "projects">,
  store: Pick<Store, "newestEngineerSession">,
  landing: { readonly card_id: string; readonly repo: string },
  buildersOnly = false,
): string | null {
  const candidates = Object.keys(config.projects ?? {}).filter((name) =>
    projectNamesRepo(config, name, landing.repo),
  );
  const [only] = candidates;
  if (candidates.length === 1 && only !== undefined) return only;
  if (candidates.length === 0) return null;
  const recorded = store.newestEngineerSession(landing.card_id, buildersOnly)?.project ?? null;
  return recorded !== null && candidates.includes(recorded) ? recorded : null;
}

/** A landing names its checkout. For older landings, use the last genuine build of the card. */
export function verifierRepository(
  config: Pick<Config, "projects">,
  store: Pick<Store, "newestEngineerSession">,
  card: string,
  landing: NewestLanding | null,
): string | undefined {
  if (landing?.repo !== undefined) return landing.repo;
  const builder = store.newestEngineerSession(card, true);
  return builder?.project == null
    ? undefined
    : repositoryPath(config, builder.project, builder.repo_key);
}

/** A verifier checks the repositories recorded for this landing, in landing order. */
export function landedVerifierRepoKeys(
  config: Pick<Config, "projects">,
  project: string | undefined,
  landing: Pick<NewestLanding, "repo" | "repos"> | null,
): Result<readonly string[] | undefined, string> {
  if (
    landing?.repo === undefined ||
    project === undefined ||
    config.projects?.[project]?.repos === undefined
  )
    return ok(undefined);
  const primary = repositoryKeyForPath(config, project, landing.repo);
  if (primary === undefined)
    return err(`the landing's checkout is no longer a named repository of project ${project}`);
  const named = config.projects?.[project]?.repos ?? {};
  const keys =
    landing.repos?.map((repo) => currentRepoKey(named, repo.repo_key) ?? repo.repo_key) ?? [];
  if (keys.length > 0 && keys[0] !== primary)
    return err(`the landing's recorded primary repository no longer matches project ${project}`);
  return ok(keys.length === 0 ? [primary] : keys);
}

/** A recorded project remains authoritative when several project names use the same checkout. */
export function verifierProject(
  config: Pick<Config, "projects">,
  store: Pick<Store, "newestEngineerSession">,
  card: string,
  repo: string,
  landing: NewestLanding | null,
): string | null {
  const project = landing?.project;
  if (project === undefined) return servingProject(config, store, { card_id: card, repo }, true);
  return projectNamesRepo(config, project, repo) ? project : null;
}

/** A verifier's own card or session row cannot establish the project that grants it staging access. */
export function confirmedVerifierProject(
  projects: Config["projects"],
  store: Pick<Store, "newestEngineerSession">,
  card: string,
  project: string | null | undefined,
  landing: NewestLanding | null,
  repoKey?: string,
): string | undefined {
  if (project == null) return undefined;
  const repo = verifierRepository({ projects }, store, card, landing);
  if (repo === undefined || repositoryPath({ projects }, project, repoKey) !== repo)
    return undefined;
  return verifierProject({ projects }, store, card, repo, landing) === project
    ? project
    : undefined;
}
