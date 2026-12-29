import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { devdHome } from "../core/config.ts";
import { describeKeyError, trackerKey } from "../trackers/key.ts";
import { realInitApi } from "../trackers/linear-init.ts";
import type { CliDeps, InitLinearApi, InitLinearIo } from "./deps.ts";

/** The state keys of `connection.states`, with the fixed name and Linear type of each. */
export const STATES: readonly (readonly [string, string, string])[] = [
  ["backlog", "Backlog", "backlog"],
  ["todo", "Todo", "unstarted"],
  ["ready", "Ready", "unstarted"],
  ["in_progress", "In Progress", "started"],
  ["in_review", "In Review", "started"],
  ["done", "Done", "completed"],
  ["canceled", "Canceled", "canceled"],
];

const DEFAULT_KEY_ENV = "LINEAR_API_KEY";
const DEFAULT_CONNECTION = "main";

const Raw = z.record(z.string(), z.unknown());

/** The init prompts and Linear calls: the test hook, else one stdin reader that every question shares. */
export function initIo(deps: CliDeps): InitLinearIo {
  return deps.initLinearIo ?? realIo();
}

function realIo(): InitLinearIo {
  let reader: ReturnType<typeof createInterface> | null = null;
  let lines: AsyncIterator<string> | null = null;
  return {
    api: realInitApi,
    ask: async (question) => {
      process.stdout.write(`${question}\n`);
      reader ??= createInterface({ input: process.stdin });
      lines ??= reader[Symbol.asyncIterator]();
      const next = await lines.next();
      return next.done ? "" : next.value.trim();
    },
    close: () => reader?.close(),
  };
}

export function readRaw(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return {};
  try {
    const parsed = Raw.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  const parsed = Raw.safeParse(value);
  return parsed.success ? parsed.data : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * Picks or creates the Linear team, project and the seven states, then writes the
 * `connection` block. Every name is looked up before it is created, so a second run finds
 * what an interrupted run made. The block is written only after every create passed.
 * A name already in the block is kept. Returns false when init must stop with exit 1, else the Linear project name (null when the step was skipped).
 */
export async function linearStep(
  deps: CliDeps,
  shared?: InitLinearIo,
  checkedWorkspace?: string,
): Promise<{ scope: LinearScope | null } | false> {
  const io = shared ?? initIo(deps);
  try {
    return { scope: await run(deps, io, checkedWorkspace) };
  } catch (e) {
    deps.err(`devd init: Linear failed: ${e instanceof Error ? e.message : String(e)}\n`);
    return false;
  } finally {
    // A reader that the caller passed in is closed by the caller.
    if (shared === undefined) io.close?.();
  }
}

/** The unit the user named: a Linear project, or one milestone of it. */
export type LinearScope = {
  readonly project: { readonly id: string; readonly name: string };
  readonly milestone: { readonly id: string; readonly name: string } | null;
  /** The team keys the project reads; set for a file connection, whose config requires them. */
  readonly teams?: string[];
};

type Held = Record<string, unknown>;

/** The milestone of the project with this name; it never creates one. */
async function findMilestone(
  api: InitLinearApi,
  project: { id: string; name: string },
  name: string,
): Promise<{ id: string; name: string }> {
  const all = await api.milestones(project.id);
  const found = all.filter((m) => m.name === name);
  const one = found[0];
  if (found.length > 1) throw new Error(`two milestones of ${project.name} are named ${name}`);
  if (one === undefined) {
    const have = all.map((m) => m.name).join(", ") || "none";
    throw new Error(`project ${project.name} has no milestone ${name}; its milestones: ${have}`);
  }
  return { id: one.id, name: one.name };
}

/** Finds or creates the team, project and states.  */
async function ensureRemote(
  api: InitLinearApi,
  held: Held,
  heldStates: Held,
  teamName: string,
  projectName: string,
  milestoneName: string,
  checkedWorkspace?: string,
): Promise<{
  workspace: string;
  names: Record<string, string>;
  teamKey: string;
  scope: LinearScope;
}> {
  const workspace = text(held.workspace) ?? checkedWorkspace ?? (await api.workspace());
  // A config written by a run of init holds the team key, so the key finds the team too.
  const same = (await api.teams()).filter((t) => t.name === teamName || t.key === teamName);
  if (same.length > 1) {
    const ids = same.map((t) => t.id).join(" and ");
    throw new Error(`two teams are named ${teamName} (${ids}); rename one and run init again`);
  }
  const team = same[0] ?? (await api.createTeam(teamName));
  if (team.key === undefined) throw new Error(`Linear did not return the key of team ${team.name}`);
  const sameProjects = (await api.projects(team.id)).filter((p) => p.name === projectName);
  if (sameProjects.length > 1) {
    const ids = sameProjects.map((p) => p.id).join(" and ");
    throw new Error(
      `two projects are named ${projectName} (${ids}); rename one and run init again`,
    );
  }
  const project = sameProjects[0] ?? (await api.createProject(team.id, projectName));
  const milestone = milestoneName === "" ? null : await findMilestone(api, project, milestoneName);
  const have = await api.states(team.id);
  const names: Record<string, string> = {};
  for (const [key, fixed, type] of STATES) {
    const name = text(heldStates[key]) ?? fixed;
    names[key] = name;
    if (!have.some((s) => s.name === name)) await api.createState(team.id, name, type);
  }

  return {
    workspace,
    names,
    teamKey: team.key,
    scope: { project: { id: project.id, name: project.name }, milestone },
  };
}

async function run(
  deps: CliDeps,
  io: InitLinearIo,
  checkedWorkspace: string | undefined,
): Promise<LinearScope | null> {
  const home = devdHome(deps.env);
  const file = join(home, "config.json");
  const raw = readRaw(file);
  if (raw === null) {
    deps.err("devd init: config.json cannot be read; the Linear step is skipped\n");
    return null;
  }
  const connections = asRecord(raw.connections);
  const id = Object.keys(connections)[0] ?? DEFAULT_CONNECTION;
  const held = asRecord(connections[id]);
  const heldStates = asRecord(held.states);
  const keyEnv = text(held.api_key_env) ?? DEFAULT_KEY_ENV;

  // The raw config: one that does not validate yet still names a worker by its hq.
  const read = trackerKey({ hq: raw.hq }, keyEnv, { kind: "poll-only", home });
  if (!read.ok) {
    deps.err(`devd init: ${describeKeyError(read.error)}; the Linear step is skipped\n`);
    return null;
  }
  const apiKey = read.value.value;
  if (apiKey === null) {
    return null;
  }

  const teamName = text(held.team) ?? (await io.ask("Linear team name (empty to skip):"));
  if (teamName === "") {
    return null;
  }
  const projectName = await io.ask("Linear project name (empty to skip):");
  if (projectName === "") {
    return null;
  }

  const milestoneName = await io.ask("Linear milestone name (empty: the whole project):");

  const { workspace, names, teamKey, scope } = await ensureRemote(
    io.api(apiKey),
    held,
    heldStates,
    teamName,
    projectName,
    milestoneName,
    checkedWorkspace,
  );
  const block = {
    ...held,
    kind: "linear",
    workspace,
    team: teamKey,
    api_key_env: keyEnv,
    states: { ...heldStates, ...names },
  };
  const next = { ...raw, connections: { ...connections, [id]: block } };
  // A run that changes nothing leaves the file as it is, byte for byte.
  if (!isDeepStrictEqual(next, raw)) {
    mkdirSync(home, { recursive: true });
    const temp = `${file}.init.tmp`;
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(temp, file);
  }
  deps.out(`linear: team ${teamKey}, project ${projectName} and the states are ready\n`);
  return scope;
}
