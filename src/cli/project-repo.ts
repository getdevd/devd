import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import {
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  validateConfig,
} from "../core/config.ts";
import { describeLockError } from "../core/locks.ts";
import { policyLock } from "../core/policy-lock.ts";
import { isEmRole } from "../core/role-rank.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import { parseCommand } from "./args.ts";
import { isObject, REAL_CONFIG_FILES, readRaw, writeFile } from "./config.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd project repo add <project> <key> <path> [--dry-run] [--reason TEXT]

Adds projects.<project>.repos.<key>.path to the HQ config. The key is letters, digits, _ and -.
The path is absolute, exists, holds a .git entry, and is not the project's repo or another key.
The same key and path is a no-op; the same key with another path is refused.
A write needs an EM, TL or operator session or the owner. --dry-run checks and prints only.
`;

const Flags = z.strictObject({
  "dry-run": z.boolean().optional(),
  reason: z.string().optional(),
});
const Positionals = z.tuple([
  z.literal("repo"),
  z.literal("add"),
  z.string().min(1),
  z.string(),
  z.string(),
]);

const KEY = /^[A-Za-z0-9_-]+$/;
const WRITE_ROLES = ["tl"];

type ProjectEntry = NonNullable<Config["projects"]>[string];

type Checked =
  | { readonly refused: string }
  | { readonly unchanged: true }
  | { readonly edited: Record<string, unknown>; readonly file: string };

/** The raw config with the new key in it, or the refusal when the raw file has another shape. */
function editedConfig(
  file: string,
  project: string,
  key: string,
  path: string,
): Record<string, unknown> | string {
  const raw = readRaw(file);
  if (typeof raw === "string") return raw;
  const projects = raw.projects;
  const rawProject = isObject(projects) ? projects[project] : undefined;
  if (!isObject(projects) || !isObject(rawProject))
    return `project: ${project} is not an object in ${file}`;
  const rawRepos = rawProject.repos;
  if (rawRepos !== undefined && !isObject(rawRepos))
    return `repos: projects.${project}.repos is not an object`;
  return {
    ...raw,
    projects: {
      ...projects,
      [project]: { ...rawProject, repos: { ...rawRepos, [key]: { path } } },
    },
  };
}

function checkoutRefusal(path: string): string | null {
  if (!isAbsolute(path)) return `path: ${path} is not absolute`;
  if (!existsSync(path)) return `path: ${path} does not exist`;
  return existsSync(join(path, ".git")) ? null : `path: ${path} is not a git checkout`;
}

/** The refusal or no-op that the key and the path of the project's existing entries decide. */
function clashOf(
  entry: ProjectEntry,
  project: string,
  key: string,
  path: string,
): { readonly refused: string } | { readonly unchanged: true } | null {
  const same = resolve(path);
  const old =
    entry.repos !== undefined && Object.hasOwn(entry.repos, key) ? entry.repos[key] : undefined;
  if (old !== undefined)
    return resolve(old.path) === same
      ? { unchanged: true }
      : { refused: `key: ${key} already names a different path (${old.path})` };
  if (resolve(entry.repo) === same)
    return { refused: `path: ${path} is already the repo of ${project}` };
  const other = Object.entries(entry.repos ?? {}).find(([, r]) => resolve(r.path) === same);
  return other === undefined
    ? null
    : { refused: `path: ${path} is already the repo key ${other[0]}` };
}

/** Runs every check on the request, in order. A refusal names the check. */
function check(home: string, project: string, key: string, path: string): Checked {
  const refused = (why: string): Checked => ({ refused: why });
  if (!KEY.test(key)) return refused(`key: ${JSON.stringify(key)} must match [A-Za-z0-9_-]+`);
  const file = join(home, "config.json");
  const loaded = loadConfig(file);
  if (!loaded.ok) return refused(describeConfigError(loaded.error));
  if (loaded.value.hq !== undefined)
    return refused("devd project repo add runs on HQ only; this machine is a worker");
  const entry = Object.hasOwn(loaded.value.projects ?? {}, project)
    ? loaded.value.projects?.[project]
    : undefined;
  if (entry === undefined) return refused(`project: no project named ${project}`);
  const bad = checkoutRefusal(path);
  if (bad !== null) return refused(bad);
  const clash = clashOf(entry, project, key, path);
  if (clash !== null) return "unchanged" in clash ? clash : refused(clash.refused);

  const edited = editedConfig(file, project, key, path);
  if (typeof edited === "string") return refused(edited);
  const valid = validateConfig(file, edited);
  if (!valid.ok)
    return refused(`schema: ${describeConfigError(valid.error).replaceAll("\n", "; ")}`);
  return { edited, file };
}

function writeRefusal(store: Store, deps: CliDeps): { from: string } | { refused: string } {
  const caller = callerOf(deps.env, store);
  if (!caller.ok) return { refused: caller.error };
  const role = caller.value.kind === "session" ? store.getSession(caller.value.from)?.role : null;
  if (caller.value.kind === "key") return { refused: "an HQ key cannot change the config" };
  if (role === null || isEmRole(role) || WRITE_ROLES.includes(role ?? ""))
    return { from: caller.value.from };
  return {
    refused:
      role === "engineer"
        ? "an Engineer session cannot change the config; ask the TL"
        : "only an EM, TL or operator session or the owner may change the config",
  };
}

function runLocked(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { "dry-run": { type: "boolean" }, reason: { type: "string" } },
    Flags,
    Positionals,
  );
  if (!parsed.ok) {
    deps.err(`devd project: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const [, , project, key, path] = parsed.value.positionals;
  const dry = parsed.value.flags["dry-run"] === true;
  const reason = parsed.value.flags.reason ?? "";
  const refuse = (why: string): number => {
    deps.err(`refused project-repo-add: ${why}\n`);
    return EXIT_USAGE;
  };
  const home = devdHome(deps.env);
  const checked = check(home, project, key, path);
  if ("refused" in checked) return refuse(checked.refused);
  if ("unchanged" in checked) {
    deps.out(`unchanged ${project}.repos.${key}\n`);
    return EXIT_OK;
  }
  if (dry) {
    deps.out(
      `dry run: every check passed; would set projects.${project}.repos.${key}.path to ${path}; nothing written\n`,
    );
    return EXIT_OK;
  }
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return refuse(describeConfigError(config.error));
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd project repo add: ${describeStoreError(store.error)}\n`);
    return EXIT_FAIL;
  }
  try {
    const who = writeRefusal(store.value, deps);
    if ("refused" in who) return refuse(who.refused);
    const failure = writeFile(checked, deps, REAL_CONFIG_FILES);
    if (failure !== null) {
      deps.err(`devd project repo add: ${failure}\n`);
      return EXIT_FAIL;
    }
    store.value.appendEvent("config.repo-added", {
      project,
      key,
      path,
      session: who.from,
      reason,
    });
    deps.out(`added projects.${project}.repos.${key}.path = ${path}\n`);
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}

export async function projectCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  if (args[0] !== "repo" || args[1] !== "add") {
    deps.err(`devd project: unknown subcommand\n${USAGE}`);
    return EXIT_USAGE;
  }
  const lock = await policyLock(join(devdHome(deps.env), "locks"), deps.clock);
  if (!lock.ok) {
    deps.err(`devd project repo add: ${describeLockError(lock.error)}\n`);
    return EXIT_FAIL;
  }
  try {
    return runLocked(args, deps);
  } finally {
    lock.value.release();
  }
}
