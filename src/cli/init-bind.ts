import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { type Config, devdHome, loadConfig, type Owns } from "../core/config.ts";
import { OWNS_KEYS } from "../core/scope.ts";
import { Store } from "../core/store.ts";
import {
  createCard,
  describeCardError,
  type OpenConnection,
  openKeyFileConnection,
} from "../trackers/cards.ts";
import { moveStage } from "../trackers/stage.ts";
import type { CliDeps, InitRunner } from "./deps.ts";
import type { LinearScope } from "./init-linear.ts";

const TEST_TITLE = "devd init check (safe to ignore)";
const TEST_BODY =
  "Made by `devd init` to prove devd can write to this scope. It is moved to canceled at once.";

/** `owner/name` of a git remote URL (ssh or https); null for anything else. */
export function repoSlug(url: string): string | null {
  const m = /[:/]([^/:]+\/[^/:]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m?.[1] ?? null;
}

async function originRepo(runner: InitRunner): Promise<{ slug: string; path: string } | null> {
  const remote = await runner.run(["git", "remote", "get-url", "origin"]);
  const slug = remote.code === 0 ? repoSlug(remote.stdout) : null;
  const top = await runner.run(["git", "rev-parse", "--show-toplevel"]);
  const path = top.code === 0 ? top.stdout.trim() : "";
  return slug === null || !path.startsWith("/") ? null : { slug, path };
}

/**
 * Binds the repo to the connection once one write works through the key file the service
 * uses: it creates a test card in the backlog and moves it to canceled. The binding is
 * written only after both calls pass. A repo already bound to another connection stops init.
 * Returns false when init must stop with exit 1.
 */
export async function bindStep(
  deps: CliDeps,
  runner: InitRunner,
  linear: LinearScope | null,
  configBefore: string | null = null,
): Promise<boolean> {
  if (linear === null) return true;
  const trackerProject = linear.project.name;
  const home = devdHome(deps.env);
  const file = join(home, "config.json");
  const loaded = loadConfig(file);
  if (!loaded.ok) {
    deps.err("devd init: config.json cannot be read; the repo binding is skipped\n");
    return true;
  }
  const config = loaded.value;
  const connection = Object.keys(config.connections ?? {})[0];
  const origin = await originRepo(runner);
  if (connection === undefined || origin === null) {
    deps.err("devd init: no connection or no origin repo; the repo binding is skipped\n");
    return true;
  }
  const repo = origin.path;
  const projects = config.projects ?? {};
  const held = Object.entries(projects).find(([, p]) => p.repo === repo);
  const name = held?.[0] ?? trackerProject;
  const clash = held === undefined ? projects[name] : undefined;
  if (clash !== undefined) {
    deps.err(`devd init: project ${name} already holds ${clash.repo}, not ${origin.slug}\n`);
    return false;
  }
  const other = held?.[1].connection;
  if (other !== undefined && other !== connection) {
    deps.err(
      `devd init: ${origin.slug} is already bound to connection ${other}, not ${connection}\n`,
    );
    return false;
  }
  const scoped = scopeOf(config, held?.[1], { name, repo, connection }, linear);
  if (scoped.conflict !== undefined) {
    refuseScope(deps, file, configBefore, {
      name,
      held: scoped.conflict,
      named: describeScope(linear),
    });
    return false;
  }
  const opened = openKeyFileConnection(scoped.staged, name, home, deps.tracker);
  if (!opened.ok) return failed(deps, "open", describeCardError(opened.error));
  // The binding, with its scope, is on disk before the test card: no tracker write is made while
  // the project has no scope rule.
  const before = readFileSync(file, "utf8");
  writeBinding(file, name, scoped.staged.projects?.[name]);
  const milestone = linear.milestone?.name ?? null;
  if (!(await checkWrite(deps, scoped.staged, home, opened.value, name, milestone))) {
    restoreFile(file, before);
    return false;
  }
  printBound(deps, { slug: origin.slug, connection, scope: describeScope(linear) });
  return true;
}

/** Stops init on a scope clash: the error names both scopes and config.json is put back as init found it. */
function refuseScope(
  deps: CliDeps,
  file: string,
  before: string | null,
  clash: { name: string; held: string; named: string },
): void {
  deps.err(
    `devd init: project ${clash.name} already owns ${clash.held}, not ${clash.named}; init does not replace a scope\n`,
  );
  // The Linear step wrote the connection; a refusal leaves config.json as init found it.
  if (before !== null) restoreFile(file, before);
  else rmSync(file, { force: true });
}

function describeScope(linear: LinearScope): string {
  return linear.milestone === null
    ? `project "${linear.project.name}"`
    : `milestone "${linear.milestone.name}" of project "${linear.project.name}"`;
}

function printBound(
  deps: CliDeps,
  bound: { slug: string; connection: string; scope: string },
): void {
  deps.out(`scope: ${bound.scope}\n`);
  deps.out(
    `bound ${bound.slug} to connection ${bound.connection}; a test card was created and canceled\n`,
  );
}

/** The scope as lists, so one value and a list of one value compare equal. */
function listed(owns: Owns): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const key of OWNS_KEYS) {
    const v = owns[key];
    if (v !== undefined) out[key] = Array.isArray(v) ? [...v].sort() : [v];
  }
  return out;
}

/**
 * The config the test card is made under. The project owns the project or milestone the user
 * named, by id, and `tracker_project` and `current_milestone` follow it. A project that already
 * has a different `owns` is a conflict: `conflict` then holds its text and nothing is staged.
 */
function scopeOf(
  config: Config,
  held: NonNullable<Config["projects"]>[string] | undefined,
  bound: { name: string; repo: string; connection: string },
  linear: LinearScope,
): { staged: Config; conflict: string | undefined } {
  const owns: Owns =
    linear.milestone === null
      ? { projects: [linear.project.id] }
      : { milestones: [linear.milestone.id] };
  const conflict =
    held?.owns !== undefined && !isDeepStrictEqual(listed(held.owns), listed(owns))
      ? JSON.stringify(held.owns)
      : undefined;
  const { current_milestone: _old, ...kept } = held ?? {};
  const project = {
    ...(linear.milestone === null ? kept : (held ?? {})),
    repo: bound.repo,
    connection: bound.connection,
    owns,
    tracker_project: linear.project.name,
    ...(linear.teams === undefined ? {} : { teams: linear.teams }),
    ...(linear.milestone === null ? {} : { current_milestone: linear.milestone.name }),
  };
  const staged = { ...config, projects: { ...config.projects, [bound.name]: project } };
  return { staged, conflict };
}

/** Creates the test card in the backlog and moves it to canceled; reports the failing step. */
async function checkWrite(
  deps: CliDeps,
  config: Config,
  home: string,
  open: OpenConnection,
  name: string,
  milestone: string | null,
): Promise<boolean> {
  const store = Store.openIn(home, config, deps.clock);
  if (!store.ok) return failed(deps, "open", `cannot open the store (${store.error.kind})`);
  try {
    const cache = { store: store.value, clock: deps.clock };
    const input = {
      title: TEST_TITLE,
      description: TEST_BODY,
      project: open.project ?? name,
      milestone,
    };
    const made = await createCard(cache, open, input);
    if (!made.ok) return failed(deps, "create", describeCardError(made.error));
    const moved = await moveStage(cache, open, made.value.id, "canceled", "init-check");
    if (moved.failure === null) return true;
    const left = `test card ${made.value.id} is left open`;
    const why =
      typeof moved.failure === "string" ? moved.failure : describeCardError(moved.failure);
    return failed(deps, "move", why, left);
  } finally {
    store.value.close();
  }
}

function failed(deps: CliDeps, step: string, why: string, extra = ""): false {
  deps.err(`devd init: the ${step} step failed: ${why}${extra === "" ? "" : `\n${extra}`}\n`);
  return false;
}

const RawConfig = z.looseObject({ projects: z.record(z.string(), z.unknown()).optional() });

/** Puts back the config as it was when the test card failed: init binds nothing then. */
function restoreFile(file: string, text: string): void {
  const temp = `${file}.init.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, file);
}

/** Writes the staged project to the file; a project that is already as staged changes nothing. */
function writeBinding(file: string, name: string, project: unknown): void {
  const raw = RawConfig.parse(JSON.parse(readFileSync(file, "utf8")));
  const projects = { ...raw.projects, [name]: project };
  if (isDeepStrictEqual(projects, raw.projects)) return;
  const temp = `${file}.init.tmp`;
  writeFileSync(temp, `${JSON.stringify({ ...raw, projects }, null, 2)}\n`);
  renameSync(temp, file);
}
