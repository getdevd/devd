import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/clock.ts";
import {
  bunTargetedKeys,
  describeConfigError,
  hasBunTestScript,
  loadRepoConfig,
  RepoConfig,
  repoConfigPath,
  setupCommandOf,
} from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { blockedText, ensureNeeds, repoKeyOf, shellRunner, storeNeeds } from "../core/needs.ts";
import { err, ok, type Result } from "../core/result.ts";
import {
  describeRunError,
  type RunDeps,
  type RunError,
  type RunOutput,
  type RunRequest,
  run,
} from "../core/run.ts";
import type { Store } from "../core/store.ts";
import { mainCheckout } from "./worktree.ts";

const TAIL_LINES = 20;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;

/** The marker a worktree gets once its setup has exited 0. */
const SETUP_MARKER = join(".devd", "setup-done");

type SetupDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly exec?:
    | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
  /**
   * The stored recipes to ensure after the setup command. `names` limits them to the ones a
   * card names; unset runs every recipe of the repo, as verify and pmv do.
   */
  readonly needs?: { readonly store: Store; readonly names?: readonly string[] } | undefined;
};

/**
 * Runs one argv on the machine that holds the worktree (a worker over ssh). With it,
 * `prepareWorktree` touches the worktree only through this call, never the local disk.
 */
export type WorktreeRunner = (
  argv: string[],
  opts?: { timeoutMs?: number },
) => Promise<{ exitCode: number | null; stdout: string }>;

async function prepareOnWorker(
  worktree: string,
  runner: WorktreeRunner,
): Promise<Result<void, string>> {
  const marker = join(worktree, SETUP_MARKER);
  if ((await runner(["test", "-f", marker])).exitCode === 0) return ok(undefined);
  const read = await runner(["cat", join(worktree, ".devd", "config.json")]);
  let json: unknown = {};
  if (read.exitCode === 0) {
    try {
      json = JSON.parse(read.stdout);
    } catch {
      return err(`${worktree}: the repo config on the worker is not JSON`);
    }
  }
  const config = RepoConfig.safeParse(json);
  if (!config.success) return err(`${worktree}: the repo config on the worker is invalid`);
  let argv: string[] | null = config.data.setup === undefined ? null : [...config.data.setup];
  if (argv === null && (await runner(["test", "-f", join(worktree, "bun.lock")])).exitCode === 0)
    argv = ["bun", "install", "--frozen-lockfile"];
  if (argv === null) return ok(undefined);
  const shown = argv.join(" ");
  const res = await runner(["sh", "-c", 'cd "$1" && shift && exec "$@"', "sh", worktree, ...argv], {
    timeoutMs: config.data.command_timeout_ms,
  });
  if (res.exitCode !== 0) return err(`${shown}: exit ${res.exitCode}\n${res.stdout}`);
  const made = await runner(["sh", "-c", 'mkdir -p "$(dirname "$1")" && : > "$1"', "sh", marker]);
  if (made.exitCode !== 0) return err(`${worktree}: the setup marker was not written`);
  return ok(undefined);
}

function tail(out: RunOutput): string {
  // The failing step writes its reason to stderr; stdout is the fallback for a tool that does not.
  const lines = (out.stderr.trim() === "" ? out.stdout : out.stderr).split("\n");
  // The split of text that ends in a newline leaves one empty last element.
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-TAIL_LINES).join("\n");
}

/**
 * Writes the default `verify.targeted_cmd` and `verify.test_globs` to the repo config at
 * `path` when `root` has a bun test script and the config sets neither. A value already there, whatever
 * its text, is left as it is. Returns true when the file changed.
 */
export function writeTargetedDefaults(path: string, root: string): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const verify: unknown = Reflect.get(raw, "verify");
  if (verify !== undefined && (typeof verify !== "object" || verify === null)) return false;
  if (verify !== undefined && ("targeted_cmd" in verify || "test_globs" in verify)) return false;
  if (!hasBunTestScript(root)) return false;
  const next = { ...raw, verify: { ...verify, ...bunTargetedKeys() } };
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}

/**
 * Makes a card worktree ready before its session starts. A worktree without the marker
 * runs the repo config's `setup` command (default: bun install when it holds a bun.lock)
 * and gets the marker when the command exits 0. A failure keeps the worktree without the
 * marker, so the next spawn runs setup again. A worktree outside the repo's
 * `.devd/worktrees` names its repo in `repo`, where the config is read.
 */
export async function prepareWorktree(
  worktree: string,
  deps: SetupDeps,
  repo?: string,
  runner?: WorktreeRunner,
): Promise<Result<void, string>> {
  if (runner !== undefined) return prepareOnWorker(worktree, runner);
  if (existsSync(join(worktree, SETUP_MARKER))) return ok(undefined);
  const root = repo === undefined ? mainCheckout(worktree) : ok(repo);
  const path = repoConfigPath(
    root.ok ? root.value : worktree,
    root.ok ? join(root.value, ".git") : "",
  );
  // A named repo may have no config (`devd pmv` runs without one): use the defaults.
  const bare = repo !== undefined && !existsSync(path);
  const config = bare
    ? ok({ setup: undefined, command_timeout_ms: DEFAULT_TIMEOUT_MS })
    : loadRepoConfig(path);
  if (!config.ok) return err(describeConfigError(config.error));
  if (!bare) writeTargetedDefaults(path, worktree);
  const argv = setupCommandOf(config.value, worktree);
  const installed =
    argv === null ? ok(undefined) : await runSetup(argv, worktree, config.value, deps);
  if (!installed.ok) return installed;
  const blocked = await ensureStored(worktree, repo, deps);
  if (blocked !== null) return err(blockedText(blocked));
  if (argv === null) return ok(undefined);
  mkdirSync(join(worktree, ".devd"), { recursive: true });
  writeFileSync(join(worktree, SETUP_MARKER), "");
  return ok(undefined);
}

/** Ensures the stored recipes of the repo; the name of the first that stays missing, or null. */
async function ensureStored(
  worktree: string,
  repo: string | undefined,
  deps: SetupDeps,
): Promise<string | null> {
  if (deps.needs === undefined) return null;
  return ensureNeeds(
    storeNeeds(deps.needs.store),
    repoKeyOf(repo ?? worktree),
    shellRunner(worktree, deps),
    deps.needs.names,
  );
}

async function runSetup(
  argv: readonly string[],
  worktree: string,
  config: { readonly command_timeout_ms: number },
  deps: SetupDeps,
): Promise<Result<void, string>> {
  const [cmd, ...args] = argv;
  if (cmd === undefined) return ok(undefined);
  const res = await (deps.exec ?? run)(
    {
      cmd,
      args,
      cwd: worktree,
      purpose: "spawn: worktree setup",
      timeoutMs: config.command_timeout_ms,
    },
    deps,
  );
  const shown = argv.join(" ");
  if (!res.ok) return err(`${shown}: ${describeRunError(res.error)}`);
  if (res.value.timedOut)
    return err(`${shown}: timed out after ${config.command_timeout_ms} ms\n${tail(res.value)}`);
  if (res.value.exitCode !== 0)
    return err(`${shown}: exit ${res.value.exitCode}\n${tail(res.value)}`);
  return ok(undefined);
}
