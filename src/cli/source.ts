import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { type Config, describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { GitRunner } from "../vcs/git.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { sessionProject } from "./session-project.ts";

const USAGE = `usage: devd source show <path> [--project <name>]

  show <path>   print one tracked file as it is on the default branch of the project's
                repository, after a fetch. It changes no worktree and no index.
`;

const GIT_TIMEOUT_MS = 10_000;

/** A repo-relative path: no empty, `.` or `..` part, no NUL, no leading `-`. */
function pathRefusal(path: string): string | null {
  if (path === "" || path.includes("\0")) return "the path is empty or has a NUL byte";
  if (isAbsolute(path) || path.startsWith("/") || /^[a-zA-Z]:/.test(path))
    return "the path must be relative to the repository root";
  if (path.startsWith("-")) return "the path must not start with -";
  if (path.split(/[\\/]/).some((p) => p === ".." || p === "." || p === ""))
    return "the path must not contain .., . or empty parts";
  return null;
}

type Call = (args: readonly string[]) => ReturnType<GitRunner>;

/** Fetches the remote default branch and returns the content of `path` there, or a reason. */
async function readAtDefault(call: Call, path: string): Promise<Result<string, string>> {
  const head = await call(["ls-remote", "--symref", "origin", "HEAD"]);
  if (!head.ok) return err(head.error);
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head.value.stdout)?.[1];
  if (head.value.exitCode !== 0 || branch === undefined)
    return err("could not read the default branch of the remote");
  const ref = `refs/remotes/origin/${branch}`;
  const spec = `+refs/heads/${branch}:${ref}`;
  const fetched = await call(["fetch", "--no-write-fetch-head", "origin", spec]);
  if (!fetched.ok) return err(fetched.error);
  if (fetched.value.exitCode !== 0) return err("the fetch failed");
  const tree = await call(["--literal-pathspecs", "ls-tree", "-z", ref, "--", path]);
  if (!tree.ok) return err(tree.error);
  const entry = tree.value.stdout
    .split("\0")
    .map((e) => /^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s.exec(e))
    .find((m) => m?.[4] === path);
  if (tree.value.exitCode !== 0 || !entry) return err(`${path} is not a tracked file on ${branch}`);
  const [, mode, kind, sha] = entry;
  if (kind !== "blob" || mode === "120000")
    return err(`${path} is not a regular tracked file on ${branch}`);
  const blob = await call(["cat-file", "blob", sha ?? ""]);
  if (!blob.ok) return err(blob.error);
  return blob.value.exitCode === 0 ? ok(blob.value.stdout) : err(`could not read ${path}`);
}

/** The repo of the named project, the session's project, or the only project. */
function repoOf(
  config: Config,
  home: string,
  deps: CliDeps,
  explicit?: string,
): Result<string, string> {
  const found = sessionProject(config, home, deps, explicit);
  if (found.error !== undefined) return err(found.error);
  const names = Object.keys(config.projects ?? {});
  const project = found.project ?? (names.length === 1 ? names[0] : undefined);
  const repo = project === undefined ? undefined : config.projects?.[project]?.repo;
  return repo === undefined ? err("name the project with --project <name>") : ok(repo);
}

/** Prints one tracked file of the project's repository at its default branch, after a fetch. */
export async function sourceCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  if (args[0] !== "show") {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const parsed = parseCommand(
    args.slice(1),
    { project: { type: "string" } },
    z.strictObject({ project: z.string().min(1).optional() }),
    z.tuple([z.string()]),
  );
  if (!parsed.ok) {
    deps.err(`devd source: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const path = parsed.value.positionals[0];
  const bad = pathRefusal(path);
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  const repo = !config.ok
    ? err(describeConfigError(config.error))
    : repoOf(config.value, home, deps, parsed.value.flags.project);
  const refusal = bad !== null ? `refused: ${bad}` : !repo.ok ? repo.error : null;
  if (refusal !== null || !repo.ok || !config.ok) {
    deps.err(`devd source: ${refusal ?? "failed"}\n`);
    return EXIT_FAIL;
  }
  const git = deps.git({
    clock: deps.clock,
    logger: new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock),
    env: Object.fromEntries(
      Object.entries(deps.env).filter((e): e is [string, string] => e[1] !== undefined),
    ),
  });
  const read = await readAtDefault(
    (a) => git({ cwd: repo.value, args: a, timeoutMs: GIT_TIMEOUT_MS }),
    path,
  );
  if (!read.ok) {
    deps.err(`devd source: ${read.error}\n`);
    return EXIT_FAIL;
  }
  deps.out(read.value);
  return EXIT_OK;
}
