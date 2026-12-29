import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { z } from "zod";
import { type Clock, systemClock } from "../core/clock.ts";
import {
  bunTargetedKeys,
  Config,
  describeConfigError,
  devdHome,
  type GateConfig,
  hasBunTestScript,
  loadRepoConfig,
  type RepoConfig,
  repoConfigPath,
  setupCommandOf,
  standaloneInstall,
  unsafeWritablePaths,
} from "../core/config.ts";
import { MemoryLogger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { describeRunError, run } from "../core/run.ts";
import type { CodeHost } from "../vcs/code-host.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE, type RepoAddIo } from "./deps.ts";

/**
 * Format a value the way biome formats JSON: objects with members get one member per
 * line, and an array stays on one line when it fits the line width.
 */
function formatConfigJson(value: unknown): string {
  return `${formatNode(value, 0, 0, 0)}\n`;
}

const LINE_WIDTH = 100;

function formatNode(value: unknown, depth: number, lead: number, trailing: number): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const flat = `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
    const simple = value.every((v) => v === null || typeof v !== "object");
    if (simple && depth * 2 + lead + flat.length + trailing <= LINE_WIDTH) return flat;
    const pad = "  ".repeat(depth + 1);
    const items = value.map(
      (v, i) => `${pad}${formatNode(v, depth + 1, 0, i < value.length - 1 ? 1 : 0)}`,
    );
    return `[\n${items.join(",\n")}\n${"  ".repeat(depth)}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    const pad = "  ".repeat(depth + 1);
    const lines = entries.map(([k, v], i) => {
      const key = `${JSON.stringify(k)}: `;
      return `${pad}${key}${formatNode(v, depth + 1, key.length, i < entries.length - 1 ? 1 : 0)}`;
    });
    return `{\n${lines.join(",\n")}\n${"  ".repeat(depth)}}`;
  }
  return JSON.stringify(value);
}

const USAGE = `usage: devd repo add <path> [--project <name>] [--default-branch <name>]
                     [--policy library|service] [--overwrite]
                     [--setup <cmd>] [--lint <cmd>] [--test <cmd>] [--test-report <path>]
                     [--targeted <cmd>] [--test-glob <glob>]...

For a stack devd does not know, the six flags from --setup to --test-glob give the
gate commands. A known stack ignores them.

Writes the repo config of a bun repo, an npm or pnpm repo that uses vitest, or a uv
repo, a pip repo or a poetry repo that uses pytest, then
runs the gate once. A bun, npm or pnpm repo with a build script and no test runner gets a
build-only config: the gate runs setup, lint and the build.
Folders outside the repo that its pytest settings or package.json scripts name as cache or
temp output are added to projects.<name>.engineer_writable of a new project. The default branch is read from the remote and confirmed, or given
with --default-branch.

--policy sets how a release happens. library (the default with no terminal) merges
without asking the owner. service asks the owner before a release or merge. On a
terminal with no --policy, the command asks. With --overwrite on an existing config,
only the release block is replaced.
With --project, a passing gate also adds the project to ~/.devd/config.json with this
repo path and sets tick.auto_spawn to true when it is unset. A project that is already
there is not changed.
`;
type PolicyName = "library" | "service";
const POLICIES: Record<PolicyName, { mode: "merge" | "ask"; authority: "em" | "owner" }> = {
  library: { mode: "merge", authority: "em" },
  service: { mode: "ask", authority: "owner" },
};
const isPolicy = (v: string): v is PolicyName => Object.hasOwn(POLICIES, v);

const TEST_REPORT = ".devd/test-report.json";
const GIT_TIMEOUT_MS = 60_000;

/** Where the written config says the gate's test report goes. */
function reportPathOf(path: string): string {
  const loaded = loadRepoConfig(path);
  return (loaded.ok ? loaded.value.test_report : undefined) ?? TEST_REPORT;
}

/** The config as a gate input, or null when it has no build-only command and no test command and report. */
function gateOf(config: RepoConfig): GateConfig | null {
  const { test, test_report, build_only, ...rest } = config;
  const base: GateConfig = {
    lint: rest.lint,
    setup: rest.setup,
    command_timeout_ms: rest.command_timeout_ms,
  };
  if (test !== undefined && test_report !== undefined) return { ...base, test, test_report };
  return build_only === undefined ? null : { ...base, build_only };
}

/**
 * The text of a step that exited non-zero: the last 20 lines of its output, and above them the
 * first `(fail)` line when a long run printed it before the tail.
 */
function failedStepText(
  name: string,
  out: { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string },
  root: string,
): string {
  const lines = `${out.stdout}${out.stderr}`.trim().split("\n");
  const tail = lines.slice(-20);
  const failed = lines.find((l) => l.startsWith("(fail)"));
  const head = failed !== undefined && !tail.includes(failed) ? [failed] : [];
  const note =
    name === "lint" && installMissing(root)
      ? "lint: dependencies are not installed (no node_modules); run the setup command\n"
      : "";
  return `${note}${name} exited with ${out.exitCode}\n${[...head, ...tail].join("\n")}`;
}

const NODE_LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "bun.lock", "bun.lockb"];

/** True when the clone has a node lockfile but no `node_modules` directory. */
function installMissing(root: string): boolean {
  return (
    !existsSync(join(root, "node_modules")) && NODE_LOCKFILES.some((f) => existsSync(join(root, f)))
  );
}

/** The gate's steps in order: setup (unless the clone is installed), lint, then test or build. */
function gateSteps(root: string, config: GateConfig): [string, readonly string[]][] {
  const test = config.test === undefined ? null : [...config.test];
  if (test !== null && test[0] === "bun" && test[1] === "test")
    test.push("--reporter=junit", `--reporter-outfile=${config.test_report}`);
  const steps: [string, readonly string[]][] = [];
  // A clone with the readiness marker is installed, unless its dependencies are gone: then the marker is stale.
  const marker = join(root, ".devd", "setup-done");
  const setup = existsSync(marker) && !installMissing(root) ? null : setupCommandOf(config, root);
  if (setup !== null) steps.push(["setup", setup]);
  steps.push(["lint", config.lint]);
  if (test !== null) steps.push(["test", test]);
  else if (config.build_only !== undefined) steps.push(["build", config.build_only]);
  return steps;
}

/**
 * The default gate: the config's setup (else the bun default of a clone with a bun.lock),
 * lint and test commands (or the build command of a build-only config) in order, so lint
 * never runs before the install. A test
 * command that is a bare `bun test` gets the JUnit reporter flags, so the run writes the
 * report at `test_report`.
 */
export async function defaultGate(
  root: string,
  config: GateConfig,
  clock: Clock = systemClock,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  const steps = gateSteps(root, config);
  const marker = join(root, ".devd", "setup-done");
  if (config.test_report !== undefined)
    mkdirSync(dirname(join(root, config.test_report)), { recursive: true });
  for (const [name, [cmd, ...args]] of steps) {
    const res = await run(
      {
        cmd: cmd ?? "",
        args,
        cwd: root,
        purpose: `repo add: ${name}`,
        timeoutMs: config.command_timeout_ms,
      },
      { clock, logger: new MemoryLogger(clock) },
    );
    if (!res.ok) return { ok: false, detail: `${name}: ${describeRunError(res.error)}` };
    if (res.value.timedOut) return { ok: false, detail: `${name} timed out` };
    if (res.value.exitCode !== 0) {
      return { ok: false, detail: failedStepText(name, res.value, root) };
    }
    if (name === "setup") {
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, "");
    }
  }
  return { ok: true, detail: "" };
}

async function defaultRemoteHead(root: string): Promise<string | null> {
  const res = await run(
    {
      cmd: "git",
      args: ["ls-remote", "--symref", "origin", "HEAD"],
      cwd: root,
      purpose: "repo add: read the remote default branch",
      timeoutMs: GIT_TIMEOUT_MS,
    },
    { clock: systemClock, logger: new MemoryLogger(systemClock) },
  );
  if (!res.ok || res.value.exitCode !== 0) return null;
  return /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(res.value.stdout)?.[1] ?? null;
}

async function defaultConfirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

type Stack =
  | "custom"
  | "bun"
  | "npm"
  | "pnpm"
  | "uv"
  | "pip"
  | "poetry"
  | "bun-build"
  | "bun-bare"
  | "npm-build"
  | "pnpm-build";
type BuildStack = "bun-build" | "npm-build" | "pnpm-build";
const isBuildStack = (s: Stack): s is BuildStack => s.endsWith("-build");

const NODE_HELP = "install node 18 or newer: https://nodejs.org/en/download";
const VITEST_REPORT = ".devd/test-report.xml";
const VITEST_GLOBS = ["**/*.test.{ts,tsx,js,jsx,mjs,cjs}", "**/*.spec.{ts,tsx,js,jsx,mjs,cjs}"];

/** The stack of the repo, or the exact refusal text. */
function detectStack(root: string): Result<Stack, string> {
  if (existsSync(join(root, "uv.lock"))) return uvStack(root);
  const node = ["package-lock.json", "pnpm-lock.yaml", "bun.lock", "bun.lockb"].some((f) =>
    existsSync(join(root, f)),
  );
  return (node ? null : pythonStack(root)) ?? nodeDetect(root);
}

function nodeDetect(root: string): Result<Stack, string> {
  if (!existsSync(join(root, "package.json")))
    return err(`${root} has no package.json; only bun, npm and pnpm repos are supported`);
  const has = (f: string) => existsSync(join(root, f));
  const npm = has("package-lock.json");
  const pnpm = has("pnpm-lock.yaml");
  if (npm && pnpm) return err("two lockfiles: package-lock.json and pnpm-lock.yaml; remove one");
  if (has("bun.lock") && (npm || pnpm))
    return err(
      `two lockfiles: bun.lock and ${npm ? "package-lock.json" : "pnpm-lock.yaml"}; remove one`,
    );
  if (npm || pnpm) return nodeStack(root, npm ? "npm" : "pnpm");
  if (has("bun.lock") || has("bun.lockb")) return ok(bunStack(root));
  if (noLockfileSetting(root)) return nodeStack(root, "npm");
  return err("no lockfile; run npm install or pnpm install first");
}

const BUN_TEST_FILE = /(\.test|_test|\.spec|_spec)\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$/;
const SKIPPED_DIRS = new Set(["node_modules", ".devd", ".git"]);

/** True when a file that `bun test` runs by name sits anywhere outside `node_modules` and `.devd`. */
function hasBunTestFile(dir: string): boolean {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((e) =>
    e.isDirectory()
      ? !SKIPPED_DIRS.has(e.name) && hasBunTestFile(join(dir, e.name))
      : BUN_TEST_FILE.test(e.name),
  );
}

/** The `scripts` of the repo's package.json, or an empty record. */
function readScripts(root: string): Record<string, string> {
  try {
    const p = z
      .object({ scripts: z.record(z.string(), z.string()).optional() })
      .safeParse(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
    return p.success ? (p.data.scripts ?? {}) : {};
  } catch {
    return {};
  }
}

/** A bun repo with a `bun test` script or a test file keeps today's config; else it has no runner. */
function bunStack(root: string): Stack {
  if (hasBunTestScript(root) || hasBunTestFile(root)) return "bun";
  return readScripts(root).build === undefined ? "bun-bare" : "bun-build";
}

/** The refusal of a repo that has no supported test runner and no build script. */
function noRunnerText(root: string): string {
  return `test runner not supported yet: ${readScripts(root).test?.trim().split(/\s+/)[0] || "none"}`;
}

/** True when the repo's `.npmrc` sets `package-lock=false`, so it has no lockfile by design. */
function noLockfileSetting(root: string): boolean {
  try {
    return /^\s*package-lock\s*=\s*false\s*$/m.test(readFileSync(join(root, ".npmrc"), "utf8"));
  } catch {
    return false;
  }
}

/** The npm install command: `npm ci` needs a lockfile. */
const npmInstall = (root: string): string =>
  existsSync(join(root, "package-lock.json")) ? "npm ci" : "npm install";

const UV_HELP = "install uv: https://docs.astral.sh/uv/getting-started/installation/";
const UV_REPORT = ".devd/test-report.xml";
const PYTEST = ["uv", "run", "pytest", `--junitxml=${UV_REPORT}`];

/** The PEP 508 name before any specifier, extra or marker, in the canonical form. */
function pepName(spec: string): string {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(spec);
  return (m?.[1] ?? "").toLowerCase().replace(/[_.]/g, "-");
}

const asRecord = (v: unknown): Record<string, unknown> =>
  z.record(z.string(), z.unknown()).catch({}).parse(v);

/** Every dependency name the pyproject declares, in the four places uv reads. */
function pyDependencyNames(py: Record<string, unknown>): Set<string> {
  const lists: unknown[] = [];
  const project = asRecord(py.project);
  lists.push(project.dependencies);
  lists.push(...Object.values(asRecord(project["optional-dependencies"])));
  lists.push(...Object.values(asRecord(py["dependency-groups"])));
  lists.push(asRecord(asRecord(py.tool).uv)["dev-dependencies"]);
  const names = new Set<string>();
  for (const list of lists)
    if (Array.isArray(list))
      for (const item of list) if (typeof item === "string") names.add(pepName(item));
  return names;
}

/** The uv stack of a repo with `uv.lock`, or the exact refusal text. The uv tool check comes later. */
function uvStack(root: string): Result<Stack, string> {
  const has = (f: string) => existsSync(join(root, f));
  const other = ["package-lock.json", "pnpm-lock.yaml", "bun.lock", "bun.lockb"].find(has);
  if (other !== undefined) return err(`two lockfiles: uv.lock and ${other}; remove one`);
  if (!has("pyproject.toml")) return err("no pyproject.toml");
  let py: Record<string, unknown>;
  try {
    py = asRecord(Bun.TOML.parse(readFileSync(join(root, "pyproject.toml"), "utf8")));
  } catch {
    return err(`${join(root, "pyproject.toml")} is not valid TOML`);
  }
  const names = pyDependencyNames(py);
  if (!names.has("pytest")) return err("test runner not supported yet: none");
  const ruff =
    Object.hasOwn(asRecord(py.tool), "ruff") ||
    has("ruff.toml") ||
    has(".ruff.toml") ||
    names.has("ruff");
  if (!ruff) return err("no lint tool: add ruff");
  return ok("uv");
}

/** The config of a uv pytest repo, without the branch and the release block. */
function uvKeys() {
  return {
    lint: ["uv", "run", "ruff", "check", "."],
    test: PYTEST,
    setup: ["uv", "sync", "--frozen"],
    test_report: UV_REPORT,
    verify: {
      targeted_cmd: [...PYTEST, "{files}"].join(" "),
      test_globs: ["**/test_*.py", "**/*_test.py"],
    },
  };
}

const PIP_HELP = "install python3: https://www.python.org/downloads/";
const POETRY_HELP = "install poetry: https://python-poetry.org/docs/#installation";

function readPyproject(root: string): Record<string, unknown> | null {
  try {
    return asRecord(Bun.TOML.parse(readFileSync(join(root, "pyproject.toml"), "utf8")));
  } catch {
    return null;
  }
}

const namesOf = (list: unknown): string[] =>
  Array.isArray(list) ? list.filter((i) => typeof i === "string").map(pepName) : [];

/** The names a requirements file lists: comment, blank and option lines are skipped. */
function requirementNames(root: string): Set<string> {
  const names = new Set<string>();
  for (const line of readFileSync(join(root, "requirements.txt"), "utf8").split("\n")) {
    const text = line.replace(/(^|\s)#.*$/, "").trim();
    if (text !== "" && !text.startsWith("-")) names.add(pepName(text));
  }
  return names;
}

/** The names poetry installs: main and non-optional group tables, and `[project].dependencies`. */
function poetryNames(py: Record<string, unknown>): Set<string> {
  const poetry = asRecord(asRecord(py.tool).poetry);
  const names = new Set(namesOf(asRecord(py.project).dependencies));
  for (const k of Object.keys(asRecord(poetry.dependencies))) names.add(pepName(k));
  for (const group of Object.values(asRecord(poetry.group))) {
    const g = asRecord(group);
    if (g.optional === true) continue;
    for (const k of Object.keys(asRecord(g.dependencies))) names.add(pepName(k));
  }
  return names;
}

/** The pip or poetry stack of a Python repo with no `uv.lock`, the refusal, or null when not Python. */
function pythonStack(root: string): Result<Stack, string> | null {
  const has = (f: string) => existsSync(join(root, f));
  const poetry = has("poetry.lock");
  const requirements = has("requirements.txt");
  if (poetry && requirements)
    return err("two Python managers: poetry.lock and requirements.txt; remove one");
  if (poetry && !has("pyproject.toml")) return err("no pyproject.toml");
  const py = has("pyproject.toml") ? readPyproject(root) : null;
  if (!poetry && !requirements && !(py !== null && Object.hasOwn(py, "project"))) return null;
  if (poetry && py === null) return err(`${join(root, "pyproject.toml")} is not valid TOML`);
  return pythonChecks(root, py ?? {}, poetry ? "poetry" : "pip");
}

/** The pytest and ruff rules of refusals 4 and 5, on the names setup installs. */
function pythonChecks(
  root: string,
  table: Record<string, unknown>,
  stack: "pip" | "poetry",
): Result<Stack, string> {
  const has = (f: string) => existsSync(join(root, f));
  let names = new Set(namesOf(asRecord(table.project).dependencies));
  if (stack === "poetry") names = poetryNames(table);
  else if (has("requirements.txt")) names = requirementNames(root);
  if (!names.has("pytest")) return err("test runner not supported yet: none");
  const ruff =
    Object.hasOwn(asRecord(table.tool), "ruff") ||
    has("ruff.toml") ||
    has(".ruff.toml") ||
    names.has("ruff");
  if (!ruff) return err("no lint tool: add ruff");
  return ok(stack);
}

/** The config of a pip or poetry pytest repo, without the branch and the release block. */
function pythonKeys(root: string, stack: "pip" | "poetry") {
  const tool = (name: string) =>
    stack === "pip" ? [`.venv/bin/${name}`] : ["poetry", "run", name];
  const pytest = [...tool("pytest"), `--junitxml=${UV_REPORT}`];
  const install =
    stack === "poetry"
      ? "poetry install --no-interaction"
      : `python3 -m venv .venv && .venv/bin/pip install ${
          existsSync(join(root, "requirements.txt")) ? "-r requirements.txt" : "-e ."
        }`;
  return {
    lint: [...tool("ruff"), "check", "."],
    test: pytest,
    setup: stack === "poetry" ? ["poetry", "install", "--no-interaction"] : ["sh", "-c", install],
    test_report: UV_REPORT,
    verify: {
      targeted_cmd: [...pytest, "{files}"].join(" "),
      test_globs: ["**/test_*.py", "**/*_test.py"],
    },
  };
}

/** A repo with no supported runner: build-only when it has a build script, else the refusal. */
function noRunner(stack: "npm" | "pnpm", scripts: Record<string, string>): Result<Stack, string> {
  if (scripts.build !== undefined) return ok(stack === "npm" ? "npm-build" : "pnpm-build");
  return err(`test runner not supported yet: ${scripts.test?.trim().split(/\s+/)[0] || "none"}`);
}

function nodeStack(root: string, stack: "npm" | "pnpm"): Result<Stack, string> {
  let pkg: unknown;
  try {
    pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch {
    return err(`${join(root, "package.json")} is not valid JSON`);
  }
  const p = z
    .object({
      scripts: z.record(z.string(), z.string()).optional(),
      dependencies: z.record(z.string(), z.unknown()).optional(),
      devDependencies: z.record(z.string(), z.unknown()).optional(),
    })
    .safeParse(pkg);
  const scripts = p.success ? (p.data.scripts ?? {}) : {};
  const deps = p.success ? { ...p.data.dependencies, ...p.data.devDependencies } : {};
  const ava = stack === "npm" && !Object.hasOwn(deps, "vitest") && Object.hasOwn(deps, "ava");
  if (!Object.hasOwn(deps, "vitest") && !ava) return noRunner(stack, scripts);
  if (ava) {
    if (!Object.hasOwn(deps, "xo") && scripts.lint === undefined) return err("no lint script");
    return ok(stack);
  }
  if (scripts.lint === undefined) return err("no lint script");
  return ok(stack);
}

const AVA_REPORT = ".devd/test-report.xml";
const AVA_TAP = `devd tap-junit --out ${AVA_REPORT} -- npx ava --tap`;

/** Whether the npm repo at `root` runs ava: it has ava and no vitest. */
function usesAva(root: string, stack: Stack): boolean {
  if (stack !== "npm") return false;
  try {
    const p = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const deps = { ...p.dependencies, ...p.devDependencies };
    return Object.hasOwn(deps, "ava") && !Object.hasOwn(deps, "vitest");
  } catch {
    return false;
  }
}

/** The config of an npm ava repo: ava's TAP output goes through `devd tap-junit`. */
function avaKeys(root: string) {
  const p = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const xo = Object.hasOwn({ ...p.dependencies, ...p.devDependencies }, "xo");
  return {
    lint: xo ? ["npx", "xo"] : ["npm", "run", "lint"],
    test: ["sh", "-c", `npm run build && npx tsc --project tsconfig.test.json && ${AVA_TAP}`],
    setup: ["sh", "-c", `${npmInstall(root)} && npx playwright install chromium firefox webkit`],
    test_report: AVA_REPORT,
    verify: { targeted_cmd: `${AVA_TAP} {files}`, test_globs: ["test/*.ts"] },
  };
}

/** The config of an npm or pnpm vitest repo, without the branch and the release block. */
function nodeKeys(root: string, stack: "npm" | "pnpm") {
  const run = stack === "npm" ? ["npm", "run"] : ["pnpm", "run"];
  const exec = stack === "npm" ? ["npx"] : ["pnpm", "exec"];
  const vitest = [...exec, "vitest", "run", "--reporter=junit", `--outputFile=${VITEST_REPORT}`];
  return {
    lint: [...run, "lint"],
    test: vitest,
    setup: stack === "npm" ? npmInstall(root).split(" ") : ["pnpm", "install", "--frozen-lockfile"],
    test_report: VITEST_REPORT,
    verify: { targeted_cmd: [...vitest, "{files}"].join(" "), test_globs: VITEST_GLOBS },
  };
}

/** The config of a test-less repo with a build script: the build is its gate. */
function buildOnlyKeys(root: string, stack: BuildStack) {
  const pm = stack === "bun-build" ? "bun" : stack === "npm-build" ? "npm" : "pnpm";
  const build = [pm, "run", "build"];
  const setup = pm === "npm" ? npmInstall(root).split(" ") : [pm, "install", "--frozen-lockfile"];
  return {
    lint: readScripts(root).lint === undefined ? build : [pm, "run", "lint"],
    build_only: build,
    setup,
  };
}

async function defaultVersion(cmd: string): Promise<string | null> {
  const res = await run(
    {
      cmd,
      args: ["--version"],
      cwd: process.cwd(),
      purpose: `repo add: ${cmd} --version`,
      timeoutMs: GIT_TIMEOUT_MS,
    },
    { clock: systemClock, logger: new MemoryLogger(systemClock) },
  );
  if (!res.ok || res.value.exitCode !== 0) return null;
  return res.value.stdout.trim();
}

const major = (v: string | null): number => Number.parseInt(v?.replace(/^v/, "") ?? "", 10);

/** The one failure line of the tool check, or null when node and the package manager fit. */
async function toolRefusal(stack: "npm" | "pnpm", io: RepoAddIo): Promise<string | null> {
  const version = io.version ?? defaultVersion;
  if (!(major(await version("node")) >= 18)) return NODE_HELP;
  const m = major(await version(stack));
  if (stack === "npm") return Number.isNaN(m) ? NODE_HELP : null;
  return m >= 8 ? null : "corepack enable pnpm";
}

function refuseExisting(root: string, overwrite: boolean): string | null {
  const path = repoConfigPath(root, resolve(root, ".git"));
  if (existsSync(path) && !overwrite) return `${path} exists; pass --overwrite to replace it`;
  return null;
}

/** The given branch, else the remote HEAD after the user confirms it. */
async function chooseBranch(
  root: string,
  given: string | undefined,
  io: RepoAddIo,
): Promise<Result<string, string>> {
  if (given !== undefined) return ok(given);
  const head = await (io.remoteHead ?? defaultRemoteHead)(root);
  if (head === null) return err("the remote has no HEAD; pass --default-branch <name>");
  if (!(io.isTTY ?? (() => process.stdin.isTTY === true))())
    return err(`no terminal to confirm ${head}; pass --default-branch ${head}`);
  if (!(await (io.confirm ?? defaultConfirm)(`Use ${head} as the default branch?`)))
    return err("default branch not confirmed; nothing written");
  return ok(head);
}

async function defaultAsk(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** The given policy, else `library` with no terminal, else the answer to one prompt and one retry. */
async function choosePolicy(
  given: string | undefined,
  io: RepoAddIo,
): Promise<Result<PolicyName, string>> {
  if (given !== undefined)
    return isPolicy(given) ? ok(given) : err(`unknown policy "${given}"; use library or service`);
  if (!(io.isTTY ?? (() => process.stdin.isTTY === true))()) return ok("library");
  const ask = io.ask ?? defaultAsk;
  for (let i = 0; i < 2; i++) {
    const answer = (await ask("Release policy, library or service? ")).trim();
    if (isPolicy(answer)) return ok(answer);
  }
  return err("no valid policy given; nothing written");
}

/** The keys of an existing config that `--overwrite` keeps, or null when it is not a JSON object. */
function keptKeys(path: string): Record<string, unknown> | null {
  try {
    const v = z.record(z.string(), z.unknown()).safeParse(JSON.parse(readFileSync(path, "utf8")));
    return v.success ? v.data : null;
  } catch {
    return null;
  }
}

const Flags = z.strictObject({
  policy: z.string().optional(),
  "default-branch": z.string().min(1).optional(),
  overwrite: z.boolean().optional(),
  setup: z.string().optional(),
  lint: z.string().optional(),
  test: z.string().optional(),
  "test-report": z.string().optional(),
  targeted: z.string().optional(),
  "test-glob": z.array(z.string()).optional(),
  project: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/)
    .optional(),
});
const Positionals = z.tuple([z.string().min(1)]);

/** An existing config keeps its keys and gets the new release block; else the bun config. */
async function buildConfig(
  root: string,
  path: string,
  policy: PolicyName,
  flags: z.infer<typeof Flags>,
  io: RepoAddIo,
  stack: Stack,
): Promise<Result<Record<string, unknown>, string>> {
  const kept = existsSync(path) ? keptKeys(path) : null;
  if (kept !== null) return ok({ ...kept, release: POLICIES[policy] });
  const branch = await chooseBranch(root, flags["default-branch"], io);
  if (!branch.ok) return branch;
  if (stack === "custom") {
    const argv = (v: string | undefined) => (v ?? "").split(" ").filter((a) => a !== "");
    return ok({
      lint: argv(flags.lint),
      test: argv(flags.test),
      setup: argv(flags.setup),
      test_report: flags["test-report"],
      default_branch: branch.value,
      verify: { targeted_cmd: flags.targeted, test_globs: flags["test-glob"] },
      release: POLICIES[policy],
    });
  }
  if (stack === "uv")
    return ok({ ...uvKeys(), default_branch: branch.value, release: POLICIES[policy] });
  if (stack === "pip" || stack === "poetry")
    return ok({
      ...pythonKeys(root, stack),
      default_branch: branch.value,
      release: POLICIES[policy],
    });
  if (isBuildStack(stack))
    return ok({
      ...buildOnlyKeys(root, stack),
      default_branch: branch.value,
      release: POLICIES[policy],
    });
  if (usesAva(root, stack))
    return ok({ ...avaKeys(root), default_branch: branch.value, release: POLICIES[policy] });
  if (stack === "npm" || stack === "pnpm")
    return ok({
      ...nodeKeys(root, stack),
      default_branch: branch.value,
      release: POLICIES[policy],
    });
  return ok({
    lint: ["bun", "run", "lint"],
    test: ["bun", "test"],
    setup: ["bun", "install", "--frozen-lockfile"],
    test_report: TEST_REPORT,
    default_branch: branch.value,
    verify: bunTargetedKeys(),
    release: POLICIES[policy],
  });
}

const RequiredRule = z.object({
  required_status_checks: z.array(z.object({ context: z.string().min(1) }).loose()),
});

/** The required check names of the branch, or why none can be named: `none` or `unreadable`. */
async function requiredChecks(
  host: CodeHost,
  branch: string,
): Promise<{ names: string[] } | { why: string }> {
  const protection = await host.branchProtection(branch);
  if (protection.kind === "unreadable") return { why: `unreadable: ${protection.detail}` };
  const rules = await host.branchRules(branch);
  if (rules.kind === "unreadable") return { why: `unreadable: ${rules.detail}` };
  const names = protection.kind === "read" ? [...protection.value.requiredChecks] : [];
  for (const rule of rules.value) {
    if (rule.type !== "required_status_checks") continue;
    const parsed = RequiredRule.safeParse(rule.parameters);
    if (!parsed.success) {
      return { why: "unreadable: a required_status_checks rule has parameters devd cannot parse" };
    }
    names.push(...parsed.data.required_status_checks.map((c) => c.context));
  }
  const unique = [...new Set(names)];
  return unique.length === 0 ? { why: "none" } : { names: unique };
}

/** A new config also names the checks that the default branch requires, when the host shows them. */
async function withRequiredChecks(
  root: string,
  path: string,
  config: Record<string, unknown>,
  deps: CliDeps,
): Promise<Record<string, unknown>> {
  const branch = config.default_branch;
  // A kept config (`--overwrite`) is not changed here.
  if (typeof branch !== "string" || (existsSync(path) && keptKeys(path) !== null)) return config;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
  let found: Awaited<ReturnType<typeof requiredChecks>>;
  try {
    const host = deps.codeHost({
      clock: deps.clock,
      logger: new MemoryLogger(deps.clock),
      env,
      cwd: root,
      timeoutMs: () => 30_000,
    });
    found = await requiredChecks(host, branch);
  } catch (e) {
    found = { why: `unreadable: ${e instanceof Error ? e.message : String(e)}` };
  }
  if ("names" in found) return { ...config, ship_checks: found.names };
  deps.out(
    found.why === "none"
      ? `repo add: no required check was found on ${branch}; ship_checks is not set\n`
      : `repo add: the required checks of ${branch} could not be read (${found.why}); ship_checks is not set\n`,
  );
  return config;
}

const TOOL_HELP: Record<string, readonly [string, string]> = {
  uv: ["uv", UV_HELP],
  pip: ["python3", PIP_HELP],
  poetry: ["poetry", POETRY_HELP],
};

/** The one failure line of the tool check of the stack, or null. */
async function stackTools(stack: Stack, io: RepoAddIo): Promise<string | null> {
  if (stack === "bun" || stack === "custom" || stack === "bun-build" || stack === "bun-bare")
    return null;
  const help = TOOL_HELP[stack];
  if (help !== undefined)
    return (await (io.version ?? defaultVersion)(help[0])) === null ? help[1] : null;
  if (stack === "npm-build" || stack === "pnpm-build")
    return toolRefusal(stack === "npm-build" ? "npm" : "pnpm", io);
  return stack === "npm" || stack === "pnpm" ? toolRefusal(stack, io) : null;
}

/** The first refusal of the repo, its tools or an existing config, or null. */
async function preflight(
  root: string,
  stack: Result<Stack, string>,
  overwrite: boolean,
  io: RepoAddIo,
): Promise<string | null> {
  if (!stack.ok) return stack.error;
  const tools = await stackTools(stack.value, io);
  return tools ?? refuseExisting(root, overwrite);
}

const CUSTOM_FLAGS: readonly (keyof z.infer<typeof Flags>)[] = [
  "setup",
  "lint",
  "test",
  "test-report",
  "targeted",
  "test-glob",
];

/**
 * The detected stack, or "custom" when it is unknown and a gate flag is given, or the refusal.
 * A build-only stack is written only with no gate flag: a bun repo with a flag keeps its bun
 * config, and an npm or pnpm repo with a flag is a stack devd does not know.
 */
function pickStack(root: string, flags: z.infer<typeof Flags>): Result<Stack, string> {
  const detected = detectStack(root);
  const missing = CUSTOM_FLAGS.filter((k) => flags[k] === undefined);
  const flagged = missing.length < CUSTOM_FLAGS.length;
  if (detected.ok && detected.value === "bun-bare")
    return flagged ? ok("bun") : err(noRunnerText(root));
  if (detected.ok && !isBuildStack(detected.value)) return detected;
  if (detected.ok && !flagged) return detected;
  if (detected.ok && detected.value === "bun-build") return ok("bun");
  if (!flagged) return detected;
  return missing[0] === undefined ? ok("custom") : err(`missing --${missing[0]}`);
}

/** Runs the gate on the written config and prints its verdict; true when it passed. */
async function runGate(root: string, path: string, deps: CliDeps, io: RepoAddIo): Promise<boolean> {
  const testReport = reportPathOf(path);
  const report = join(root, testReport);
  const started = deps.clock.now();
  const loaded = loadRepoConfig(path);
  if (!loaded.ok) {
    deps.err(`devd repo add: ${describeConfigError(loaded.error)}\n`);
    return false;
  }
  const timeout = io.timeoutMs === undefined ? {} : { command_timeout_ms: io.timeoutMs };
  const gateConfig = gateOf(loaded.value);
  if (gateConfig === null) {
    deps.err("devd repo add: the written config has no test command and report\n");
    return false;
  }
  const needsReport = gateConfig.test !== undefined;
  if (needsReport) rmSync(report, { force: true });
  const result = await (io.gate ?? defaultGate)(root, { ...gateConfig, ...timeout });
  const seconds = ((deps.clock.now() - started) / 1000).toFixed(1);
  if (!result.ok) {
    deps.err(`repo add: gate fail after ${seconds} s\n${result.detail}\n`);
    return false;
  }
  if (needsReport && (!existsSync(report) || !statSync(report).isFile())) {
    deps.err(
      `repo add: gate fail after ${seconds} s: the run wrote no test report at ${testReport}\n`,
    );
    return false;
  }
  deps.out(`repo add: gate pass in ${seconds} s\n`);
  return true;
}

/** True when the repo holds a config and the call has no flag that would change it. */
function usesExistingConfig(root: string, flags: z.infer<typeof Flags>): boolean {
  if (flags.overwrite === true || flags.policy !== undefined) return false;
  if (CUSTOM_FLAGS.some((k) => flags[k] !== undefined)) return false;
  return existsSync(repoConfigPath(root, resolve(root, ".git")));
}

/** Finishes the setup of a repo whose config loads: no write, no stack detection. */
async function useExisting(
  root: string,
  parsed: { flags: z.infer<typeof Flags>; positionals: readonly [string] },
  deps: CliDeps,
  io: RepoAddIo,
): Promise<number> {
  const path = repoConfigPath(root, resolve(root, ".git"));
  const loaded = loadRepoConfig(path);
  if (!loaded.ok) {
    deps.err(`devd repo add: ${path}: ${describeConfigError(loaded.error)}\n`);
    return EXIT_FAIL;
  }
  deps.out(`repo add: using the existing config ${path}\n`);
  if (!(await runGate(root, path, deps, io))) return EXIT_FAIL;
  const project = parsed.flags.project;
  const writable = writableFolders(root, project, deps);
  if (project === undefined) {
    const found = writable.length === 0 ? "" : `; add to engineer_writable: ${writable.join(" ")}`;
    deps.out(`next: devd repo add ${parsed.positionals[0]} --project <name>${found}\n`);
    return EXIT_OK;
  }
  return activate(project, root, deps, writable);
}

/** `devd repo add <path>`: writes the repo config of a bun repo and runs the gate once. */
export async function repoCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  if (args[0] !== "add") {
    deps.err(`devd repo: expected "add"\n${USAGE}`);
    return EXIT_USAGE;
  }
  const parsed = parseCommand(
    args.slice(1),
    {
      "default-branch": { type: "string" },
      policy: { type: "string" },
      overwrite: { type: "boolean" },
      setup: { type: "string" },
      lint: { type: "string" },
      test: { type: "string" },
      "test-report": { type: "string" },
      targeted: { type: "string" },
      "test-glob": { type: "string", multiple: true },
      project: { type: "string" },
    },
    Flags,
    Positionals,
  );
  if (!parsed.ok) {
    deps.err(`devd repo add: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const io = deps.repoAdd ?? {};
  const root = resolve(deps.cwd, parsed.value.positionals[0]);
  if (usesExistingConfig(root, parsed.value.flags))
    return useExisting(root, parsed.value, deps, io);
  const stack = pickStack(root, parsed.value.flags);
  const refusal = await preflight(root, stack, parsed.value.flags.overwrite === true, io);
  if (refusal !== null) {
    deps.err(`devd repo add: ${refusal}\n`);
    return EXIT_FAIL;
  }
  const path = repoConfigPath(root, resolve(root, ".git"));
  const policy = await choosePolicy(parsed.value.flags.policy, io);
  if (!policy.ok) {
    deps.err(`devd repo add: ${policy.error}\n`);
    return EXIT_FAIL;
  }
  const built = await buildConfig(
    root,
    path,
    policy.value,
    parsed.value.flags,
    io,
    stack.ok ? stack.value : "bun",
  );
  if (!built.ok) {
    deps.err(`devd repo add: ${built.error}\n`);
    return EXIT_FAIL;
  }
  const config = await withRequiredChecks(root, path, built.value, deps);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, formatConfigJson(config));
  deps.out(`repo add: wrote ${path}\n`);

  if (!(await runGate(root, path, deps, io))) return EXIT_FAIL;
  const project = parsed.value.flags.project;
  const writable = writableFolders(root, project, deps);
  if (project === undefined) {
    const found = writable.length === 0 ? "" : `; add to engineer_writable: ${writable.join(" ")}`;
    deps.out(`next: devd repo add ${parsed.value.positionals[0]} --project <name>${found}\n`);
    return EXIT_OK;
  }
  return activate(project, root, deps, writable);
}

const CACHE_FLAG =
  /--(?:cache-dir|cache-location|cacheDir)(?:=|\s+)("[^"]*"|'[^']*'|[^\s;&|<>()]+)/g;
const BASETEMP_FLAG = /--basetemp(?:=|\s+)("[^"]*"|'[^']*'|\S+)/g;

const unquote = (v: string): string => v.replace(/^(["'])(.*)\1$/, "$2");

function flagValues(text: string, re: RegExp): string[] {
  return [...text.matchAll(re)].map((m) => unquote(m[1] ?? ""));
}

/** The folders that pytest settings and package.json scripts name as cache or temp output. */
function declaredFolders(root: string): string[] {
  const out: string[] = [];
  const py = existsSync(join(root, "pyproject.toml")) ? readPyproject(root) : null;
  const ini = asRecord(asRecord(asRecord(py?.tool).pytest).ini_options);
  if (typeof ini.cache_dir === "string") out.push(ini.cache_dir);
  const addopts = Array.isArray(ini.addopts) ? ini.addopts.join(" ") : ini.addopts;
  if (typeof addopts === "string") out.push(...flagValues(addopts, BASETEMP_FLAG));
  try {
    const text = readFileSync(join(root, "pytest.ini"), "utf8");
    for (const m of text.matchAll(/^\s*cache_dir\s*[=:]\s*(.+?)\s*$/gm))
      out.push(unquote(m[1] ?? ""));
    out.push(...flagValues(text, BASETEMP_FLAG));
  } catch {
    // no pytest.ini
  }
  for (const script of Object.values(readScripts(root)))
    out.push(...flagValues(script, CACHE_FLAG));
  return out;
}

/** The absolute folders outside `root` that the repo declares, with `~` and `$HOME` expanded. */
export function declaredWritable(root: string, home: string): string[] {
  const found = new Set<string>();
  for (const raw of declaredFolders(root)) {
    const path = raw
      .replace(/^~(?=\/|$)/, home)
      .replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
    if (path === "" || !isAbsolute(path)) continue;
    const rel = relative(root, path);
    const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
    if (!outside) continue;
    found.add(resolve(path));
  }
  return [...found];
}

/**
 * The declared folders that the guard allows, after one line for each that it refuses. With
 * `--project` the folder is checked against the config the project would have.
 */
function writableFolders(root: string, project: string | undefined, deps: CliDeps): string[] {
  const home = deps.env.HOME ?? homedir();
  const found = declaredWritable(root, home);
  if (found.length === 0) return [];
  const file = join(devdHome(deps.env), "config.json");
  const data = existsSync(file) ? (readGlobalQuiet(file) ?? {}) : {};
  const projects = z.record(z.string(), z.unknown()).catch({}).parse(data.projects);
  const name = project ?? "repo-add-check";
  const kept: string[] = [];
  for (const path of found) {
    const probe = Config.safeParse({
      ...data,
      projects: { ...projects, [name]: { repo: root, engineer_writable: [path] } },
    });
    const hit = probe.success ? unsafeWritablePaths(file, probe.data)[0] : undefined;
    if (hit === undefined) kept.push(path);
    else deps.out(`repo add: left out of engineer_writable: ${hit.message}\n`);
  }
  return kept;
}

function readGlobalQuiet(file: string): Record<string, unknown> | null {
  try {
    const v = z.record(z.string(), z.unknown()).safeParse(JSON.parse(readFileSync(file, "utf8")));
    return v.success ? v.data : null;
  } catch {
    return null;
  }
}

/** The global config as an object, or null after the refusal is printed. */
function readGlobal(file: string, deps: CliDeps): Record<string, unknown> | null {
  let current: unknown = {};
  if (existsSync(file)) {
    try {
      current = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      deps.err(`devd repo add: ${file} is not valid JSON; the project was not added\n`);
      return null;
    }
  }
  const base = z.record(z.string(), z.unknown()).safeParse(current);
  if (base.success) return base.data;
  deps.err(`devd repo add: ${file} is not a JSON object; the project was not added\n`);
  return null;
}

/** On a standalone install no lead session runs, so the tick starts cards without one. */
function standaloneStart(
  data: Record<string, unknown>,
  tick: Record<string, unknown>,
): { start_without_tl?: true } {
  return standaloneInstall(data) && tick.start_without_tl === undefined
    ? { start_without_tl: true }
    : {};
}

/** The `projects.<name>` entry of a new project: its repo and the writable folders found. */
function newProject(root: string, writable: readonly string[]): Record<string, unknown> {
  return writable.length > 0 ? { repo: root, engineer_writable: writable } : { repo: root };
}

/** Says that the repository is registered but devd can read no card of the project yet. */
function noteNoConnection(project: string, root: string, deps: CliDeps, again = false): void {
  deps.out(
    `repo add: repository ${root} is ${again ? "already " : ""}registered, but project ${project} has no tracker connection; ` +
      `next: run devd init in ${root}\n`,
  );
}

/** Says that a new project is active, or that it has no connection. */
function noteNew(project: string, root: string, connected: boolean, deps: CliDeps): void {
  if (connected) deps.out(`repo add: project ${project} is active\n`);
  else noteNoConnection(project, root, deps);
}

/** Whether `projects.<project>` of the config names a connection that the config holds. */
function hasConnection(data: Record<string, unknown>, project: string): boolean {
  const projects = z.record(z.string(), z.unknown()).catch({}).parse(data.projects);
  const entry = z.object({ connection: z.string() }).safeParse(projects[project]);
  if (!entry.success) return false;
  const connections = z.record(z.string(), z.unknown()).catch({}).parse(data.connections);
  return Object.hasOwn(connections, entry.data.connection);
}

/** Says that the project is already there, and which writable folders it could get. */
function noteKnown(
  project: string,
  root: string,
  connected: boolean,
  writable: readonly string[],
  deps: CliDeps,
): void {
  if (connected) deps.out(`repo add: project ${project} is already active: already registered\n`);
  else noteNoConnection(project, root, deps, true);
  if (writable.length > 0)
    deps.out(`repo add: add to projects.${project}.engineer_writable: ${writable.join(" ")}\n`);
}

/**
 * Adds `projects.<project>` to the global config and sets `tick.auto_spawn` to true only when
 * it is unset, and the `writable` folders for a new project. A project that is already there, and a hand-set `tick.auto_spawn`, stay as they are.
 */
function activate(
  project: string,
  root: string,
  deps: CliDeps,
  writable: readonly string[],
): number {
  const file = join(devdHome(deps.env), "config.json");
  const data = readGlobal(file, deps);
  if (data === null) return EXIT_FAIL;
  const projects = z.record(z.string(), z.unknown()).catch({}).parse(data.projects);
  const known = Object.hasOwn(projects, project);
  const tick = z.record(z.string(), z.unknown()).catch({}).parse(data.tick);
  const spawnOff = tick.auto_spawn === false;
  const turnOn = tick.auto_spawn === undefined;
  if (known) noteKnown(project, root, hasConnection(data, project), writable, deps);
  if (!known || turnOn) {
    const next = {
      ...data,
      projects: known ? projects : { ...projects, [project]: newProject(root, writable) },
      tick: turnOn ? { ...tick, auto_spawn: true, ...standaloneStart(data, tick) } : tick,
    };
    const checked = Config.safeParse(next);
    if (!checked.success) {
      deps.err(`devd repo add: ${file} would not be valid; the project was not added\n`);
      return EXIT_FAIL;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    if (!known) noteNew(project, root, hasConnection(next, project), deps);
  }
  deps.out(
    spawnOff ? "auto spawn is off: tick.auto_spawn is false\n" : "tick.auto_spawn is true\n",
  );
  return EXIT_OK;
}
