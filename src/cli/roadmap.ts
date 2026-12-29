import { existsSync, readFileSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { MemoryLogger } from "../core/log.ts";
import { run } from "../core/run.ts";
import {
  type Check,
  checksOf,
  passingOnBase,
  type ReplayPorts,
  replayable,
  repoLines,
} from "../eval/roadmap-case.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd roadmap check-base [--repo <name>[=<path>]]... <card-file>...

Runs each replayable check of the card files in the current folder, which is the base.
Replayable: [unit], [pre-merge] or host: local, with a run: command. [post-deploy] is not run.
Exits 1 and names each check that passes here, and each check that is broken: its program or
script file does not exist here. Such a check proves nothing.
A path that starts with checks/ is read from the checks folder beside the card file.
--repo <name> names the repo of the current folder (default: the folder name).
--repo <name>=<path> adds a repo at <path>; repeat it to check several repos in one call. Each
check runs in the folder of the repo it names. A check that names a repo not given is not run.
`;

const BUILTINS = new Set([
  "cd",
  "test",
  "[",
  "echo",
  "true",
  "false",
  "exit",
  "export",
  "set",
  ":",
  ".",
  "source",
  "printf",
  "read",
  "eval",
  "exec",
  "if",
  "then",
  "else",
  "fi",
  "for",
  "while",
  "do",
  "done",
  "!",
  "{",
  "}",
  "unset",
  "type",
  "command",
  "wait",
  "trap",
  "pwd",
  "umask",
  "shift",
]);
const SCRIPT_RUNNERS = new Set(["bash", "sh", "node", "python", "python3", "deno"]);

const unquote = (t: string): string => t.replace(/^(['"])(.*)\1$/, "$2");

/** Bun options that take their value as the next word. */
const BUN_VALUE_FLAGS = new Set([
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--rerun-each",
  "--preload",
  "-r",
  "--reporter",
  "--reporter-outfile",
  "--coverage-reporter",
  "--coverage-dir",
  "--max-concurrency",
  "--cwd",
  "--config",
  "-c",
  "--env-file",
  "--conditions",
  "--define",
  "-d",
  "--tsconfig-override",
]);

/** Bun options whose value is a file. */
const BUN_FILE_FLAGS = new Set([
  "--preload",
  "-r",
  "--config",
  "-c",
  "--env-file",
  "--tsconfig-override",
]);

/** The words of `args` that are operands, and the values of file options: never other values. */
function bunFiles(args: readonly string[]): { operands: string[]; options: string[] } {
  const out: { operands: string[]; options: string[] } = { operands: [], options: [] };
  for (let i = 0; i < args.length; i += 1) {
    const w = args[i] ?? "";
    if (BUN_FILE_FLAGS.has(w)) out.options.push(args[i + 1] ?? "");
    if (BUN_VALUE_FLAGS.has(w)) i += 1;
    else if (!w.startsWith("-")) out.operands.push(w);
  }
  return out;
}

const UNSAFE = /[$`(*?]/;

const onPath = (prog: string, dir: string): boolean =>
  prog.includes("/")
    ? existsSync(resolve(dir, prog))
    : (process.env.PATH ?? "").split(delimiter).some((p) => p !== "" && existsSync(join(p, prog)));

/** The simple commands of `command`, each a list of words; quotes keep separators and spaces. */
function simpleCommands(command: string): string[][] {
  const tokens = command.match(/(?:'[^']*'|"[^"]*"|[^\s;&|'"])+|[;&|]+/g) ?? [];
  const out: string[][] = [[]];
  for (const t of tokens) {
    if (/^[;&|]+$/.test(t)) out.push([]);
    else out[out.length - 1]?.push(t);
  }
  return out;
}

/** The file words of a runner's arguments that must exist; none when they are inline code. */
function filesOf(runner: string, args: readonly string[]): string[] | undefined {
  if (runner === "bun") {
    const b = bunFiles(args);
    return [...b.operands.filter((f) => /[/]|\.[cm]?[jt]sx?$/.test(unquote(f))), ...b.options];
  }
  if (args.some((w) => /^-\w*[ce]$/.test(w))) return undefined;
  return args.filter((w) => !w.startsWith("-")).slice(0, 1);
}

/** Why one simple command names no program or script file in `dir`, if so. */
function missingOne(dir: string, all: readonly string[]): string | undefined {
  const words = [...all];
  while (words[0] !== undefined && /^[A-Za-z_]\w*=/.test(words[0])) words.shift();
  const prog = unquote(words[0] ?? "");
  if (prog === "" || BUILTINS.has(prog) || UNSAFE.test(prog)) return undefined;
  if (!onPath(prog, dir)) return `program ${prog} does not exist`;
  const runner = basename(prog);
  let args = words.slice(1);
  if (runner === "bun" && (args[0] === "test" || args[0] === "run")) args = args.slice(1);
  else if (!SCRIPT_RUNNERS.has(runner)) return undefined;
  const files = filesOf(runner, args);
  if (files === undefined) return undefined;
  const missing = files
    .map(unquote)
    .find((f) => f !== "" && !f.startsWith("-") && !UNSAFE.test(f) && !existsSync(resolve(dir, f)));
  return missing === undefined ? undefined : `file ${missing} does not exist`;
}

/** The first program or script file of `command` that does not exist in `dir`, with why. */
export function missingIn(dir: string, command: string): string | undefined {
  for (const seg of simpleCommands(command)) {
    const why = missingOne(dir, seg);
    if (why !== undefined) return why;
  }
  return undefined;
}

const TIMEOUT_MS = 600_000;

/** Runs a check with bash in the current folder; a timeout or a start failure is a fail. */
function bashExec(deps: Pick<CliDeps, "clock" | "cwd">): ReplayPorts["exec"] {
  const logger = new MemoryLogger(deps.clock);
  return async (dir, command) => {
    const r = await run(
      {
        cmd: "bash",
        args: ["-c", command],
        cwd: dir,
        purpose: "roadmap check-base",
        timeoutMs: TIMEOUT_MS,
      },
      { clock: deps.clock, logger },
    );
    return r.ok && !r.value.timedOut ? (r.value.exitCode ?? 1) : 1;
  };
}

/** Reads `checks/` as the folder beside the card file, which the replay copies into the checkout. */
function withChecks(command: string, cardDir: string, cwd: string): string {
  if (!existsSync(join(cardDir, "checks")) || existsSync(join(cwd, "checks"))) return command;
  return command.replace(/(^|[\s'"=])checks\//g, `$1${join(cardDir, "checks")}/`);
}

type Deps = Pick<CliDeps, "clock" | "cwd" | "out" | "err">;

/** The folder a check runs in: its repo's root; a check with no repo: uses the card's only repo, or the only root given, else the cwd. */
function rootOf(k: Check, text: string, roots: ReadonlyMap<string, string>, cwd: string) {
  if (k.repo !== undefined) return roots.get(k.repo);
  const named = repoLines(text);
  const lone = named.length === 1 ? named[0] : roots.size === 1 ? [...roots.keys()][0] : undefined;
  return (lone === undefined ? undefined : roots.get(lone)) ?? cwd;
}

/** Checks one card file in the cwd; the number of broken checks and of checks that pass. */
async function checkFile(
  file: string,
  text: string,
  roots: ReadonlyMap<string, string>,
  deps: Deps,
  exec: ReplayPorts["exec"],
): Promise<number> {
  const cardDir = dirname(resolve(deps.cwd, file));
  const checks = checksOf(text);
  let bad = 0;
  const live: { k: Check; dir: string }[] = [];
  for (const k of checks) {
    if (k.run === undefined) continue;
    const dir = rootOf(k, text, roots, deps.cwd);
    if (dir === undefined) {
      deps.out(`not run here: ${file}: ${k.run} (repo ${k.repo} was not given with --repo)\n`);
      continue;
    }
    const why = replayable(k) ? missingIn(dir, withChecks(k.run, cardDir, dir)) : undefined;
    if (why === undefined) live.push({ k, dir });
    else {
      bad += 1;
      deps.out(`broken, not a pass on base: ${file}: ${k.run} (${why})\n`);
    }
  }
  for (const { k, dir } of live) {
    const [hit] = await passingOnBase([k], dir, (d, command) =>
      exec(d, withChecks(command, cardDir, d)),
    );
    if (hit === undefined) continue;
    bad += 1;
    deps.out(`passes on base: ${file}: ${k.run}\n`);
  }
  return bad;
}

/** Reads the leading `--repo <name>[=<path>]` options: the repo roots, and the card files. */
function parseRepos(
  rest: readonly string[],
  cwd: string,
): { roots: Map<string, string>; files: string[] } | undefined {
  const roots = new Map<string, string>();
  let i = 0;
  while (rest[i] === "--repo") {
    const v = rest[i + 1];
    if (v === undefined || v === "" || v.startsWith("-")) return undefined;
    const eq = v.indexOf("=");
    if (eq === -1) roots.set(v, cwd);
    else if (eq === 0 || eq === v.length - 1) return undefined;
    else roots.set(v.slice(0, eq), resolve(cwd, v.slice(eq + 1)));
    i += 2;
  }
  if (roots.size === 0) roots.set(basename(cwd), cwd);
  return { roots, files: rest.slice(i) };
}

/** `devd roadmap check-base [--repo <name>[=<path>]]... <card-file>...`. */
export async function roadmapCommand(
  args: readonly string[],
  deps: Deps,
  exec: ReplayPorts["exec"] = bashExec(deps),
): Promise<number> {
  const [verb, ...rest] = args;
  const parsed = parseRepos(rest, deps.cwd);
  const files = parsed?.files ?? [];
  if (
    verb !== "check-base" ||
    parsed === undefined ||
    files.length === 0 ||
    files.some((f) => f.startsWith("-"))
  ) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  let bad = 0;
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      deps.err(`devd roadmap check-base: cannot read ${file}\n`);
      return EXIT_USAGE;
    }
    bad += await checkFile(file, text, parsed.roots, deps, exec);
  }
  return bad === 0 ? EXIT_OK : EXIT_FAIL;
}
