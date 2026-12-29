import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  type Config,
  describeConfigError,
  devdHome,
  HQ_MACHINE,
  loadConfig,
} from "../core/config.ts";
import { normalizeRepoPath } from "../core/repositories.ts";
import { err, ok, type Result } from "../core/result.ts";
import { describeStoreError, Store } from "../core/store.ts";
import type { CliDeps } from "./deps.ts";
import { sessionProject } from "./session-project.ts";

/** True when `dir` or a parent holds `.git`: a folder in a clone, a file in a linked worktree. */
function insideGitCheckout(dir: string): boolean {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return true;
    if (dirname(at) === at) return false;
  }
}

/**
 * The project of the card: the flag, else the one project recorded on the card's own
 * sessions, else the caller's session project. Undefined when none is known.
 */
function projectOfCard(
  store: Store,
  config: Config,
  home: string,
  deps: Pick<CliDeps, "env" | "clock">,
  card: string,
  explicit?: string,
): Result<string | undefined, string> {
  if (explicit === undefined) {
    const recorded = new Set(
      store
        .listSessions()
        .map((row) => (row.card_id === card ? row.project : null))
        .filter(
          (name): name is string => name !== null && Object.hasOwn(config.projects ?? {}, name),
        ),
    );
    const [only] = recorded;
    if (recorded.size === 1 && only !== undefined) return ok(only);
  }
  const selected = sessionProject(config, home, deps, explicit);
  return selected.error === undefined ? ok(selected.project) : err(selected.error);
}

type FolderPick = (
  store: Store,
  config: Config,
  home: string,
  deps: Pick<CliDeps, "env" | "clock">,
) => Result<string, string>;

/**
 * The deps a repo command runs with: unchanged when the caller's folder is inside a git
 * checkout, else with `cwd` set to the folder `pick` chooses. Else the one-line refusal.
 */
function inRepoFolder(deps: CliDeps, pick: FolderPick): Result<CliDeps, string> {
  if (insideGitCheckout(deps.cwd)) return ok(deps);
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return err(describeConfigError(config.error));
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) return err(describeStoreError(store.error));
  try {
    const dir = pick(store.value, config.value, home, deps);
    return dir.ok ? ok({ ...deps, cwd: dir.value }) : dir;
  } finally {
    store.value.close();
  }
}

/** `inRepoFolder`, with the refusal printed as one `<command>: ...` line; null after it. */
export function repoDeps(deps: CliDeps, pick: FolderPick, command: string): CliDeps | null {
  const chosen = inRepoFolder(deps, pick);
  if (chosen.ok) return chosen.value;
  deps.err(`${command}: ${chosen.error}\n`);
  return null;
}

/** Picks the configured repo of the card's project. */
export function projectRepo(card: string, explicit: string | undefined): FolderPick {
  return (store, config, home, deps) => {
    const project = projectOfCard(store, config, home, deps, card, explicit);
    if (!project.ok) return project;
    const repo = project.value === undefined ? undefined : config.projects?.[project.value]?.repo;
    if (repo === undefined)
      return err(
        `${card} has no known project and this folder is not a git checkout; pass --project <name>`,
      );
    return ok(normalizeRepoPath(repo, deps.env.HOME ?? homedir()));
  };
}

/**
 * Picks the card's HQ worktree whose folder exists: the only one, or the one of the project's
 * primary repo (the `repos` entry at the project's `repo` path).
 */
export function cardWorktree(card: string): FolderPick {
  return (store, config, home, deps) => {
    const rows = store
      .listWorktrees()
      .filter((w) => w.card_id === card && w.machine === HQ_MACHINE && existsSync(w.path));
    const project = projectOfCard(store, config, home, deps, card);
    const entry =
      project.ok && project.value !== undefined ? config.projects?.[project.value] : undefined;
    const primary = Object.entries(entry?.repos ?? {}).find(
      ([, r]) => entry !== undefined && normalizeRepoPath(r.path) === normalizeRepoPath(entry.repo),
    )?.[0];
    const chosen =
      rows.length === 1
        ? rows
        : rows.filter((w) => primary !== undefined && w.repo_key === primary);
    const [only] = chosen;
    return chosen.length === 1 && only !== undefined
      ? ok(only.path)
      : err(
          `${card} has no single HQ worktree to verify in and this folder is not a git checkout; run devd verify from the card's worktree`,
        );
  };
}
