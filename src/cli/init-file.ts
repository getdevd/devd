import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { devdHome } from "../core/config.ts";
import type { CliDeps, InitLinearIo } from "./deps.ts";
import { asRecord, type LinearScope, readRaw, STATES } from "./init-linear.ts";

const CONNECTION = "main";
const PREFIX = /^[A-Z][A-Z0-9]*$/;

/**
 * Which tracker the Linear or file step runs. A config that holds a connection uses its kind;
 * a config with `hq` is a worker and keeps the Linear step. Only a config with neither is asked.
 * Returns false when init must stop with exit 1.
 */
export async function trackerKind(
  deps: CliDeps,
  io: InitLinearIo,
): Promise<"linear" | "file" | false> {
  const raw = readRaw(join(devdHome(deps.env), "config.json"));
  if (raw === null || raw.hq !== undefined) return "linear";
  const held = Object.values(asRecord(raw.connections))[0];
  if (held !== undefined) return asRecord(held).kind === "file" ? "file" : "linear";
  const answer = (await io.ask("Tracker: linear or file? (empty: linear)")).toLowerCase();
  if (answer === "" || answer === "linear") return "linear";
  if (answer === "file") return "file";
  deps.err(`devd init: the tracker is linear or file, not ${answer}\n`);
  return false;
}

/** The tracker file as init reads it: only what init needs is typed, every other field is kept. */
const Entry = z.looseObject({ id: z.string(), name: z.string() });
const TrackerFile = z.looseObject({
  id_prefix: z.string().optional(),
  next_number: z.number().optional(),
  states: z.array(Entry).default([]),
  projects: z.array(Entry).default([]),
  milestones: z.record(z.string(), z.array(Entry)).default({}),
  cards: z.array(z.looseObject({ id: z.string() })).default([]),
});
type TrackerFile = z.infer<typeof TrackerFile>;

/** The number a card id ends in, or 0. */
function numberOf(id: string): number {
  const n = Number(id.slice(id.lastIndexOf("-") + 1));
  return Number.isInteger(n) ? n : 0;
}

/** The first `${stem}${n}` that no id in `taken` has. */
function freeId(stem: string, taken: readonly string[]): string {
  let n = taken.length + 1;
  while (taken.includes(`${stem}${n}`)) n++;
  return `${stem}${n}`;
}

function write(file: string, value: unknown): void {
  mkdirSync(join(file, ".."), { recursive: true });
  const temp = `${file}.init.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, file);
}

/** The tracker file when it exists (null when not) and its id prefix: kept from the file, else asked. False: exit 1. */
async function loadFile(
  deps: CliDeps,
  io: InitLinearIo,
  path: string,
): Promise<{ file: TrackerFile | null; prefix: string } | false> {
  if (existsSync(path)) {
    try {
      const file = TrackerFile.parse(JSON.parse(readFileSync(path, "utf8")));
      return { file, prefix: file.id_prefix ?? "T" };
    } catch (e) {
      deps.err(`devd init: cannot read ${path}: ${e instanceof Error ? e.message : String(e)}\n`);
      return false;
    }
  }
  const prefix = (await io.ask("Issue id prefix (empty: T):")) || "T";
  if (PREFIX.test(prefix)) return { file: null, prefix };
  deps.err(`devd init: the id prefix ${prefix} must match ${PREFIX.source}\n`);
  return false;
}

/** Adds to `next` what the file lacks: the states, the project, the milestone and a safe next number. */
function addScope(
  next: TrackerFile,
  prefix: string,
  projectName: string,
  milestoneName: string,
): { project: { id: string; name: string }; milestone: { id: string; name: string } | null } {
  for (const [key, name, type] of STATES) {
    if (!next.states.some((s) => s.name === name))
      next.states.push({ id: `state-${key}`, name, type });
  }
  let project = next.projects.find((p) => p.name === projectName);
  if (project === undefined) {
    project = {
      id: freeId(
        "project-",
        next.projects.map((p) => p.id),
      ),
      name: projectName,
    };
    next.projects.push(project);
  }
  let milestone: { id: string; name: string } | null = null;
  if (milestoneName !== "") {
    const list = next.milestones[project.id] ?? [];
    milestone = list.find((m) => m.name === milestoneName) ?? null;
    if (milestone === null) {
      const all = Object.values(next.milestones)
        .flat()
        .map((m) => m.id);
      milestone = { id: freeId("new-milestone-", all), name: milestoneName };
      list.push({ ...milestone, sortOrder: list.length + 1 });
      next.milestones[project.id] = list;
    }
  }
  // A new card with a used number replaces the old card, so the next number clears every card.
  const highest = Math.max(0, ...next.cards.map((c) => numberOf(c.id)));
  next.next_number = Math.max(next.next_number ?? 1, highest + 1);
  next.id_prefix = prefix;
  return { project, milestone };
}

/**
 * Asks the project, the milestone and (for a new file) the id prefix, then writes the tracker
 * file and the `file` connection. An existing tracker file is read and kept: its prefix is
 * used, what it lacks is added, and the next card number is put above every card it holds.
 * Returns false when init must stop with exit 1, else the scope (null when skipped).
 */
export async function fileStep(
  deps: CliDeps,
  io: InitLinearIo,
): Promise<{ scope: LinearScope | null } | false> {
  const home = devdHome(deps.env);
  const configFile = join(home, "config.json");
  const raw = readRaw(configFile);
  if (raw === null) {
    deps.err("devd init: config.json cannot be read; the file tracker step is skipped\n");
    return { scope: null };
  }
  const connections = asRecord(raw.connections);
  const id = Object.keys(connections)[0] ?? CONNECTION;
  const held = asRecord(connections[id]);
  const path =
    typeof held.file === "string" && held.file !== "" ? held.file : join(home, "tracker.json");

  const projectName = await io.ask("Project name (empty to skip):");
  if (projectName === "") return { scope: null };
  const milestoneName = await io.ask("Milestone name (empty: the whole project):");

  const loaded = await loadFile(deps, io, path);
  if (loaded === false) return false;
  const { file, prefix } = loaded;
  const before = file ?? TrackerFile.parse({});
  const next = structuredClone(before);
  const { project, milestone } = addScope(next, prefix, projectName, milestoneName);
  if (file === null || !isDeepStrictEqual(next, before)) write(path, next);

  // The config requires the seven state names of a connection, a file connection too.
  const names = Object.fromEntries(STATES.map(([key, name]) => [key, name]));
  const block = {
    ...held,
    kind: "file",
    file: path,
    states: { ...names, ...asRecord(held.states) },
  };
  const config = { ...raw, connections: { ...connections, [id]: block } };
  if (!isDeepStrictEqual(config, raw)) write(configFile, config);
  deps.out(`file tracker: ${path}; project ${projectName} is ready\n`);
  return {
    scope: {
      project: { id: project.id, name: project.name },
      milestone,
      teams: [prefix],
    },
  };
}
