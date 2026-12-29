import { type Config, devdHome } from "../core/config.ts";
import { trackerId, trackerIdOf } from "../core/ids.ts";
import { evidenceMembershipRefusal, matchingTrackerProjects } from "../core/spec-evidence.ts";
import {
  describeCardError,
  openConnection,
  tlConnectionEnv,
  trackerError,
} from "../trackers/cards.ts";
import type { CliDeps } from "./deps.ts";

type ProjectEntries = [string, NonNullable<Config["projects"]>[string]][];
type Resolution = { project?: string; error?: string };
type ProjectLookup = { resolveLead: boolean; untracked: boolean };

/** Evidence of a tracked card belongs to the project confirmed by this exact connection. */
export async function confirmEvidenceProject(
  config: Config,
  card: string,
  deps: CliDeps,
  home: string,
  project: string,
): Promise<string | null> {
  const settings = config.projects?.[project];
  if (settings?.connection === undefined) return null;
  const opened = openConnection(
    config,
    project,
    tlConnectionEnv(config, project, deps.env, home),
    deps.tracker,
  );
  if (!opened.ok) return describeCardError(opened.error);
  const found = await opened.value.tracker.cardProject(trackerId(card));
  if (!found.ok) return describeCardError(trackerError(opened.value, found.error));
  return evidenceMembershipRefusal(config, card, project, opened.value.name, found.value);
}

function connectionsOf(projects: ProjectEntries): Map<string, string> {
  const connections = new Map<string, string>();
  for (const [name, project] of projects) {
    if (project.connection !== undefined) connections.set(project.connection, name);
  }
  return connections;
}

async function lookup(
  config: Config,
  card: string,
  deps: CliDeps,
  projects: ProjectEntries,
  selected: string | undefined,
  scope: ProjectLookup,
): Promise<Resolution> {
  const connections = connectionsOf(projects);
  const preferred = projects.find(([name]) => name === selected)?.[1].connection;
  const ordered = [...connections].sort(
    ([a], [b]) => Number(b === preferred) - Number(a === preferred),
  );
  const matches = new Set<string>();
  let foundCard = false;
  for (const [connection, projectName] of ordered) {
    const opened = openConnection(
      config,
      projectName,
      tlConnectionEnv(config, projectName, deps.env, devdHome(deps.env)),
      deps.tracker,
    );
    if (!opened.ok) return { error: describeCardError(opened.error) };
    const found = await opened.value.tracker.cardProject(trackerId(card));
    if (!found.ok) {
      if (found.error.kind === "not-found") continue;
      return { error: describeCardError(trackerError(opened.value, found.error)) };
    }
    foundCard = true;
    if (found.value === null) continue;
    for (const name of matchingTrackerProjects(config, connection, found.value)) matches.add(name);
    // A selected project is authoritative only after its own tracker confirms the card.
    if (selected && matches.has(selected)) return { project: selected };
  }
  return matchResult(matches, foundCard, card, selected, scope);
}

function matchResult(
  matches: Set<string>,
  foundCard: boolean,
  card: string,
  selected: string | undefined,
  scope: ProjectLookup,
): Resolution {
  if (scope.resolveLead && matches.size === 0)
    return !foundCard && scope.untracked && selected !== undefined
      ? { project: selected }
      : { error: `the tracker did not confirm an owning tech lead for ${trackerIdOf(card)}` };
  if (selected !== undefined && matches.has(selected)) return { project: selected };
  const [project] = matches;
  if (matches.size === 1 && project !== undefined) return { project };
  if (matches.size === 0 && foundCard) return selected === undefined ? {} : { project: selected };
  return {
    error: `cannot resolve ${trackerIdOf(card)}'s project for spec.rounds; choose --project <name>`,
  };
}

/** Find the card's configured project when a project override could affect the cap. */
export async function specProject(
  config: Config,
  card: string,
  deps: CliDeps,
  selected: string | undefined,
  explicit: boolean,
  resolveLead = false,
): Promise<Resolution> {
  if (explicit && selected !== undefined && config.projects?.[selected] === undefined) {
    return { error: `no project named "${selected}" in the config` };
  }
  if (selected !== undefined && config.projects?.[selected] === undefined) selected = undefined;
  const projects = Object.entries(config.projects ?? {});
  if (!resolveLead && !projects.some(([, p]) => p.spec?.rounds !== undefined))
    return { ...(selected === undefined ? {} : { project: selected }) };
  const untracked = selected !== undefined && config.projects?.[selected]?.connection === undefined;
  if (!resolveLead && untracked && selected !== undefined) return { project: selected };
  const resolved = await lookup(config, card, deps, projects, selected, { resolveLead, untracked });
  if (
    resolved.error !== undefined ||
    selected === undefined ||
    resolved.project === selected ||
    resolved.project === undefined
  )
    return resolved;
  return { error: `${trackerIdOf(card)} belongs to project ${resolved.project}, not ${selected}` };
}
