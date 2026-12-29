import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import {
  CHIEF_DISPLAY_NAME,
  type Config,
  DEFAULT_CHIEF_DISPLAY_NAME,
  devdHome,
  loadConfig,
  SKIP_BYPASS_PROMPT,
  standaloneInstall,
} from "../core/config.ts";
import { run } from "../core/run.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { installTimer } from "../poll/timer.ts";
import {
  BROWSER_FIX,
  BROWSER_PROBE,
  sandboxHostCheck,
  sandboxItems,
} from "../sessions/claude/sandbox.ts";
import { claudeConfigPath, trustWorktree } from "../sessions/claude/trust.ts";
import { toolsNeededOf } from "../sessions/machine.ts";
import {
  type CliDeps,
  EXIT_FAIL,
  EXIT_OK,
  EXIT_USAGE,
  type InitLinearIo,
  type InitLingerIo,
  type InitRunner,
  type InitTool,
} from "./deps.ts";
import { bindStep, repoSlug } from "./init-bind.ts";
import { fileStep, trackerKind } from "./init-file.ts";
import {
  ensureKeysStep,
  firstKey,
  firstSetup,
  firstSetupNeedsTerminal,
  keyIo,
} from "./init-key.ts";
import { asRecord, initIo, linearStep, readRaw } from "./init-linear.ts";
import { memoryGuard, realMemoryGuardIo } from "./memory-guard.ts";
import { realProbe } from "./probe.ts";

/** The tools init checks on every platform, in report order. */
export const INIT_TOOLS: readonly InitTool[] = ["git", "tmux", "gh", "bun", "claude"];

/** Exit codes of `devd init`: a tool is missing; only the claude login is missing. */
const EXIT_INIT_MISSING = 10;
const EXIT_INIT_LOGIN = 11;
/** Exit code of `devd init` when a key or an answer is needed and stdin is no terminal. */
const EXIT_INIT_TERMINAL = 13;

const APT: Record<InitTool, string> = {
  git: "sudo apt-get install -y git",
  tmux: "sudo apt-get install -y tmux",
  gh: "sudo apt-get install -y gh",
  bun: "curl -fsSL https://bun.sh/install | bash",
  claude: "curl -fsSL https://claude.ai/install.sh | bash",
  strace: "sudo apt-get install -y strace",
  shellcheck: "sudo apt-get install -y shellcheck",
  gitleaks:
    "curl -sSfL https://github.com/gitleaks/gitleaks/releases/download/v8.18.4/gitleaks_8.18.4_linux_$(uname -m | sed 's/aarch64/arm64/;s/x86_64/x64/').tar.gz | sudo tar -xz -C /usr/local/bin gitleaks",
  codex: "npm install -g @openai/codex",
};
/** The dnf package name where it differs from the apt one. */
const DNF_NAME: Partial<Record<string, string>> = { shellcheck: "ShellCheck" };
const APT_INSTALL = "sudo apt-get install -y ";

/** True on Linux with `dnf` and no `apt-get`: the fix lines name dnf. */
function usesDnf(runner: InitRunner): boolean {
  return runner.os === "linux" && !runner.has("apt-get") && runner.has("dnf");
}

/** A fix line with its apt install command written for dnf; any other line stays. */
function forDnf(fix: string, tool: string): string {
  return fix.startsWith(APT_INSTALL)
    ? `sudo dnf install -y ${DNF_NAME[tool] ?? fix.slice(APT_INSTALL.length)}`
    : fix;
}

const BREW: Record<Exclude<InitTool, "strace">, string> = {
  git: "brew install git",
  tmux: "brew install tmux",
  gh: "brew install gh",
  bun: "brew install oven-sh/bun/bun",
  claude: "brew install --cask claude-code",
  shellcheck: "brew install shellcheck",
  gitleaks: "brew install gitleaks",
  codex: "brew install codex",
};

/**
 * The tools that a session start enforces and that INIT_TOOLS does not already name, from the
 * same `toolsNeededOf` that preflight uses: `codex` only when a review kind uses it first.
 */
function sessionTools(deps: CliDeps): readonly InitTool[] {
  const loaded = loadConfig(join(devdHome(deps.env), "config.json"));
  const config: Config = loaded.ok ? loaded.value : {};
  return toolsNeededOf(config, deps.env, deps.clock).filter((t) => !INIT_TOOLS.includes(t));
}

/** Exit code of `devd init` when only the GitHub or git identity checks failed. */
const EXIT_INIT_GITHUB = 12;

/** The model init writes to `claude_model` when the key is unset. */
export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-5";

const NOTE = "github note:";
const LOGIN_COMMAND = "claude auth login";

/** The real runner: looks tools up on PATH; the login check runs `claude auth status`. */
function realInitRunner(deps: CliDeps): InitRunner {
  const path = deps.env.PATH ?? "";
  return {
    os: process.platform === "darwin" ? "darwin" : "linux",
    has: (tool) => deps.which(tool, path) !== null,
    claudeLoggedIn: () =>
      realProbe.claudeLoggedIn(deps.env, { clock: deps.clock, logger: { log: () => {} } }),
    run: async (argv) => {
      const [cmd = "", ...rest] = argv;
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
      const res = await run(
        { cmd, args: rest, purpose: "devd init check", timeoutMs: 15_000, env },
        { clock: deps.clock, logger: { log: () => {} } },
      );
      return res.ok && !res.value.timedOut
        ? { code: res.value.exitCode, stdout: res.value.stdout, stderr: res.value.stderr }
        : { code: null, stdout: "" };
    },
  };
}

/** The GitHub repos (owner/name) of the configured project checkouts, without duplicates. */
async function configuredRepos(runner: InitRunner, deps: CliDeps): Promise<string[]> {
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (!config.ok) return [];
  const slugs = new Set<string>();
  for (const project of Object.values(config.value.projects ?? {})) {
    const remote = await runner.run(["git", "-C", project.repo, "remote", "get-url", "origin"]);
    const slug = remote.code === 0 ? repoSlug(remote.stdout) : null;
    if (slug !== null) slugs.add(slug);
  }
  return [...slugs];
}

const PushReply = z.object({ permissions: z.object({ push: z.literal(true) }) });

/** The gh checks: installed, logged in, push access to each configured repo. */
async function ghLines(runner: InitRunner, deps: CliDeps): Promise<string[]> {
  if ((await runner.run(["gh", "--version"])).code !== 0) {
    const fix = runner.os === "darwin" ? BREW.gh : usesDnf(runner) ? forDnf(APT.gh, "gh") : APT.gh;
    return [`gh is missing: ${fix}`];
  }
  if ((await runner.run(["gh", "auth", "status"])).code !== 0) {
    return ["gh is not logged in: gh auth login"];
  }
  const repos = await configuredRepos(runner, deps);
  if (repos.length === 0) return [`${NOTE} no repo is set in config.json; skipped the push check`];
  const lines: string[] = [];
  for (const repo of repos) {
    const reply = await runner.run(["gh", "api", `repos/${repo}`]);
    if (reply.code === 0 && pushAllowed(reply.stdout)) continue;
    lines.push(`gh has no push access to ${repo}: ask the owner for write access`);
  }
  return lines;
}

/** The GitHub and git identity checks; one instruction line per failed check. */
async function githubLines(
  runner: InitRunner,
  deps: CliDeps,
  ghMissing: boolean,
): Promise<string[]> {
  // A missing gh is already named by the tool step, so it gets no second line.
  const lines = ghMissing ? [] : await ghLines(runner, deps);
  for (const key of ["user.name", "user.email"]) {
    const got = await runner.run(["git", "config", key]);
    if (got.code !== 0 || got.stdout.trim() === "") {
      lines.push(`git ${key} is unset: git config --global ${key} "<value>"`);
    }
  }
  return lines;
}

function pushAllowed(stdout: string): boolean {
  try {
    return PushReply.safeParse(JSON.parse(stdout)).success;
  } catch {
    return false;
  }
}

/**
 * Writes the defaults of the config: DEFAULT_CLAUDE_MODEL to `claude_model` when the key is unset,
 * and on a one-machine install `operator.enabled: true` when there is no `operator` key. Keeps all
 * other keys. Returns true when it turned the chief of staff on.
 */
function ensureDefaults(deps: CliDeps, withOperator: boolean): boolean {
  const file = join(devdHome(deps.env), "config.json");
  let raw: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed = z
        .record(z.string(), z.unknown())
        .safeParse(JSON.parse(readFileSync(file, "utf8")));
      if (!parsed.success) return false;
      raw = parsed.data;
    } catch {
      return false;
    }
  }
  const model = raw.claude_model === undefined;
  const cos = withOperator && raw.operator === undefined && standaloneInstall(raw);
  if (!model && !cos) return false;
  mkdirSync(devdHome(deps.env), { recursive: true });
  const temp = `${file}.init.tmp`;
  writeFileSync(
    temp,
    `${JSON.stringify(
      {
        ...raw,
        ...(model ? { claude_model: DEFAULT_CLAUDE_MODEL } : {}),
        ...(cos ? { operator: { enabled: true } } : {}),
      },
      null,
      2,
    )}\n`,
  );
  renameSync(temp, file);
  return cos;
}

/** True on a one-machine install whose config has the chief of staff on. */
function chiefOfStaffOn(deps: CliDeps): boolean {
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  return config.ok && standaloneInstall(config.value) && config.value.operator?.enabled === true;
}

/** After init turned the chief of staff on: moves what waits at em for ops, as `devd operator on` does. */
function moveForChiefOfStaff(deps: CliDeps): void {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  // With no store file there is nothing that waits; init makes none.
  if (!config.ok || !existsSync(config.value.db_path ?? join(home, "devd.db"))) return;
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd init: warning: ${describeStoreError(opened.error)}\n`);
    return;
  }
  try {
    opened.value.moveWaitingMessages("on");
  } finally {
    opened.value.close();
  }
}

const LINGER_STOP = "the timer stops when you log out; run: loginctl enable-linger <user>";

function realLingerIo(): InitLingerIo {
  return {
    isTTY: () => process.stdin.isTTY === true,
    confirm: async (question) => {
      const reader = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await new Promise<string>((done) =>
          reader.question(`${question} [y/N] `, done),
        );
        return /^y(es)?$/i.test(answer.trim());
      } finally {
        reader.close();
      }
    },
  };
}

/** The scheduler step: installs the poll timer, then asks before it enables linger. Returns false when the install failed. */
async function schedulerStep(runner: InitRunner, deps: CliDeps): Promise<boolean> {
  if (runner.os !== "linux" && runner.os !== "darwin") {
    deps.out("scheduler: skipped; the poll timer needs Linux (systemd) or macOS (launchd)\n");
    return true;
  }
  if ((await installTimer(deps)) !== EXIT_OK) {
    deps.err("init: the scheduler step failed; the steps after it are left\n");
    return false;
  }
  // A launchd agent runs while the user is logged in; linger is a Linux question.
  if (runner.os === "darwin") return true;
  const io = deps.initLingerIo ?? realLingerIo();
  const user = deps.env.USER ?? deps.env.LOGNAME ?? "";
  const yes = io.isTTY() && (await io.confirm("Enable linger so the timer runs after logout?"));
  if (!yes) {
    deps.out(`${LINGER_STOP}\n`);
    return true;
  }
  const res = await runner.run(["loginctl", "enable-linger", ...(user === "" ? [] : [user])]);
  if (res.code !== 0) {
    const why = (res.stderr ?? "").trim();
    deps.err(
      `init: loginctl enable-linger failed (${res.code === null ? "did not start" : `exit ${res.code}`})${why === "" ? "" : `: ${why}`}\n`,
    );
    deps.out(`${LINGER_STOP}\n`);
  }
  return true;
}

/** The sandbox report lines, and how many items are missing. */
async function sandboxLines(runner: InitRunner): Promise<{ text: string; missing: number }> {
  const result = await sandboxHostCheck({
    os: runner.os,
    has: (p) => runner.has(p),
    run: async (argv) => (await runner.run(argv)).code,
  });
  const missing = result.ok ? [] : result.missing;
  let text = "";
  // A missing bwrap means the user-namespace check did not run, so it gets no line.
  for (const item of sandboxItems(runner.os)) {
    if (item === "user namespaces" && !runner.has("bwrap")) continue;
    text += `sandbox ${item}: ${missing.some((m) => m.what === item) ? "missing" : "ok"}\n`;
  }
  const dnf = usesDnf(runner);
  for (const m of missing) {
    text += `install sandbox ${m.what}: ${dnf ? forDnf(m.fix, m.what) : m.fix}\n`;
  }
  return { text, missing: missing.length };
}

/** The browser report line on Linux, and whether the browser is missing. Nothing is installed. */
async function browserLines(runner: InitRunner): Promise<{ text: string; missing: number }> {
  if (runner.os !== "linux") return { text: "", missing: 0 };
  const found = (await runner.run(["sh", "-c", BROWSER_PROBE])).code === 0;
  if (found) return { text: "browser: ok\n", missing: 0 };
  return { text: `browser: missing\ninstall browser: ${BROWSER_FIX}\n`, missing: 1 };
}

/**
 * The memory guard note on a Linux HQ: the fix for each missing part, or `could not check` with
 * the error. A fake init runner with no `memoryGuard` skips it, so no test reads the host.
 */
async function memoryLines(runner: InitRunner, deps: CliDeps): Promise<string> {
  if (runner.os !== "linux") return "";
  const io = deps.memoryGuard ?? (deps.initRunner === undefined ? realMemoryGuardIo(deps) : null);
  if (io === null) return "";
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (config.ok && config.value.hq !== undefined) return "";
  const guard = await memoryGuard(io, false);
  if (guard.state === "ok") return "";
  if (guard.state === "could not check") return `memory guard: could not check: ${guard.error}\n`;
  return guard.fixes.map((f) => `memory guard (${f.part}): ${f.fix}\n`).join("");
}

/** One fix line per missing tool: `<tool> is missing: <fix>` for a session tool, else `install <tool>: <fix>`. */
function fixLines(runner: InitRunner, missing: readonly InitTool[], extra: readonly InitTool[]) {
  let text = "";
  for (const tool of missing) {
    const fix =
      runner.os === "darwin" && tool !== "strace"
        ? BREW[tool]
        : usesDnf(runner)
          ? forDnf(APT[tool], tool)
          : APT[tool];
    text += extra.includes(tool) ? `${tool} is missing: ${fix}\n` : `install ${tool}: ${fix}\n`;
  }
  return text;
}

/** The report text of the tool, login, GitHub and git identity checks, and what the exit code needs. */
async function initReport(runner: InitRunner, deps: CliDeps) {
  const base: readonly InitTool[] = runner.os === "linux" ? [...INIT_TOOLS, "strace"] : INIT_TOOLS;
  const extra = sessionTools(deps);
  const tools: readonly InitTool[] = [...base, ...extra];
  const missing = tools.filter((t) => !runner.has(t));
  let text = "";
  // A session-start tool gets a fix line only when it is missing, so a clean report stays short.
  for (const tool of base) {
    text += `${tool}: ${missing.includes(tool) ? "missing" : "installed"}\n`;
  }
  let loggedIn = false;
  if (missing.includes("claude")) {
    text += "claude login: unknown (claude is missing)\n";
  } else {
    loggedIn = await runner.claudeLoggedIn();
    text += `claude login: ${loggedIn ? "logged in" : "logged out"}\n`;
  }
  text += fixLines(runner, missing, extra);
  if (missing.length === 0 && !loggedIn) text += `${LOGIN_COMMAND}\n`;
  const sandbox = await sandboxLines(runner);
  text += sandbox.text;
  const browser = await browserLines(runner);
  text += browser.text;
  text += await memoryLines(runner, deps);
  const github = await githubLines(runner, deps, missing.includes("gh"));
  for (const line of github) text += `${line}\n`;
  return {
    text,
    missing: missing.length + sandbox.missing + browser.missing,
    loggedIn,
    github,
  };
}

/** The step of the chosen tracker kind; false when the kind was refused or its step failed. */
async function kindStep(
  deps: CliDeps,
  io: InitLinearIo,
  kind: Awaited<ReturnType<typeof trackerKind>>,
  first: boolean,
): Promise<Awaited<ReturnType<typeof linearStep>>> {
  if (kind === false) return false;
  if (kind === "file") return fileStep(deps, io);
  const checked = first ? await firstKey(deps, io) : undefined;
  return checked === false ? false : linearStep(deps, io, checked?.workspace);
}

/**
 * The tracker question and the Linear or file step. A refused answer (a bad tracker or prefix)
 * puts config.json back as init found it, since the defaults were written before the question.
 */
async function trackerStep(
  deps: CliDeps,
  configFile: string,
  before: { text: string | null },
): Promise<Awaited<ReturnType<typeof linearStep>>> {
  const io = initIo(deps);
  try {
    if (!(await bypassStep(deps, io, configFile, before))) return false;
    const configBefore = before.text;
    const first = firstSetup(deps);
    const kind = await trackerKind(deps, io);
    const done = await kindStep(deps, io, kind, first);
    if (done === false && kind !== "linear") {
      if (configBefore === null) rmSync(configFile, { force: true });
      else writeFileSync(configFile, configBefore);
    }
    if (done !== false) await chiefNameStep(deps, io, configFile);
    return done;
  } finally {
    io.close?.();
  }
}

/** True when the Claude user settings already hold the skip setting as true. */
function claudeAcceptsBypass(deps: CliDeps): boolean {
  const dir = deps.env.CLAUDE_CONFIG_DIR;
  const folder =
    dir === undefined || dir === "" ? join(deps.env.HOME ?? homedir(), ".claude") : dir;
  try {
    const held: unknown = JSON.parse(readFileSync(join(folder, "settings.json"), "utf8"));
    return asRecord(held)[SKIP_BYPASS_PROMPT] === true;
  } catch {
    return false;
  }
}

const BYPASS_QUESTION =
  "devd runs Claude in bypass permissions mode: Claude then runs commands without asking.\n" +
  'The README section "Permissions" lists the limits. Do you agree? (yes or no)';

/** The config text of before init, with the user's yes added. */
function withYes(text: string | null): string | null {
  let held: Record<string, unknown> = {};
  try {
    if (text !== null) held = asRecord(JSON.parse(text));
  } catch {
    return text;
  }
  if (held.claude_bypass_accepted === true) return text;
  return `${JSON.stringify({ ...held, claude_bypass_accepted: true }, null, 2)}\n`;
}

/**
 * Asks once for bypass permissions mode and stores a yes in `claude_bypass_accepted`. No question
 * when a yes is stored or the Claude user settings accept the mode. Any answer but yes, and the
 * end of the input, refuse: the caller exits with a failure.
 */
async function bypassStep(
  deps: CliDeps,
  io: InitLinearIo,
  configFile: string,
  before: { text: string | null },
): Promise<boolean> {
  if (await bypassAnswered(deps, io, configFile)) {
    // A later refusal puts config.json back as init found it, but with the yes the user just gave.
    const held = loadConfig(configFile);
    if (held.ok && held.value.claude_bypass_accepted === true) before.text = withYes(before.text);
    return true;
  }
  // A refusal puts config.json back as init found it, since the defaults were written before.
  const configBefore = before.text;
  if (configBefore === null) rmSync(configFile, { force: true });
  else writeFileSync(configFile, configBefore);
  return false;
}

async function bypassAnswered(deps: CliDeps, io: InitLinearIo, configFile: string) {
  const config = loadConfig(configFile);
  if (config.ok && config.value.claude_bypass_accepted === true) return true;
  if (claudeAcceptsBypass(deps)) return true;
  const answer = (await io.ask(BYPASS_QUESTION)).trim().toLowerCase();
  if (answer !== "yes" && answer !== "y") {
    deps.err("devd init: devd cannot run without bypass permissions mode.\n");
    return false;
  }
  const raw = readRaw(configFile);
  if (raw === null) {
    deps.err("devd init: cannot store the answer: config.json is not a JSON object\n");
    return false;
  }
  writeFileSync(
    configFile,
    `${JSON.stringify({ ...raw, claude_bypass_accepted: true }, null, 2)}\n`,
  );
  return true;
}

/** The name question reaches the user only in a terminal; the key input knows whether there is one. */
const chiefNameTerminal = (deps: CliDeps): boolean => keyIo(deps).isTTY?.() ?? true;

/** True when init asks for the name: a terminal, the chief of staff on, and no name stored yet. */
function asksChiefName(deps: CliDeps, configFile: string): boolean {
  if (!chiefNameTerminal(deps)) return false;
  const config = loadConfig(configFile);
  return (
    config.ok &&
    standaloneInstall(config.value) &&
    config.value.operator?.enabled !== false &&
    config.value.chief_of_staff?.display_name === undefined
  );
}

/**
 * Asks what to call the chief of staff and stores a non-empty answer in
 * `chief_of_staff.display_name`. A refused name prints the rule and asks once more; a second
 * refusal keeps the default.
 */
async function chiefNameStep(deps: CliDeps, io: InitLinearIo, configFile: string): Promise<void> {
  if (!asksChiefName(deps, configFile)) return;
  const question = `What do you want to call your chief of staff? (empty: ${DEFAULT_CHIEF_DISPLAY_NAME})`;
  let name = await io.ask(question);
  if (name !== "" && !CHIEF_DISPLAY_NAME.test(name)) {
    deps.err(
      `devd init: a name starts with a letter or digit and has at most 40 letters, digits, spaces, _ or - (${CHIEF_DISPLAY_NAME.source})\n`,
    );
    name = await io.ask(question);
    if (name !== "" && !CHIEF_DISPLAY_NAME.test(name)) {
      deps.err(`devd init: keeping the default name ${DEFAULT_CHIEF_DISPLAY_NAME}\n`);
      return;
    }
  }
  const raw = name === "" ? null : readRaw(configFile);
  if (raw === null) return;
  const held = asRecord(raw.chief_of_staff);
  writeFileSync(
    configFile,
    `${JSON.stringify({ ...raw, chief_of_staff: { ...held, display_name: name } }, null, 2)}\n`,
  );
}

/** The exit of a call with arguments: `--help` prints the usage and passes; any other argument is refused. Null with none. */
function argsRefusal(args: readonly string[], deps: CliDeps): number | null {
  if (args.length === 0) return null;
  if (args.length === 1 && args[0] === "--help") {
    deps.out("usage: devd init\n");
    return EXIT_OK;
  }
  deps.err("devd init: takes no arguments\nusage: devd init\n");
  return EXIT_USAGE;
}

/** The last line about the chief of staff when it is on: holds the name of its session. */
function chiefLine(deps: CliDeps, configFile: string): void {
  if (!chiefOfStaffOn(deps)) return;
  const config = loadConfig(configFile);
  const name =
    (config.ok ? config.value.chief_of_staff?.display_name : undefined) ??
    DEFAULT_CHIEF_DISPLAY_NAME;
  deps.out(
    `chief of staff: on; session name: ${name}; devd poll starts its session. Turn it off with: devd operator off\n`,
  );
}

/** `devd init`: reports the tools, the claude login, GitHub access and git identity. Installs and enables the poll timer, and enables linger after a yes; writes a default `claude_model`. */
export async function initCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const refused = argsRefusal(args, deps);
  if (refused !== null) return refused;
  const runner = deps.initRunner ?? realInitRunner(deps);
  const report = await initReport(runner, deps);
  // Taken before any init write, so a scope refusal can put the file back as the user had it.
  const configFile = join(devdHome(deps.env), "config.json");
  const configBefore = existsSync(configFile) ? readFileSync(configFile, "utf8") : null;
  ensureDefaults(deps, false);
  deps.out(report.text);
  // A failed later step keeps its own error, but a missing tool still wins the exit code.
  const failed = report.missing > 0 ? EXIT_INIT_MISSING : EXIT_FAIL;
  if (!(await trustStep(deps))) return failed;
  const keyStop = await keyStep(deps);
  if (keyStop === "failed") return failed;
  if (keyStop === "terminal") return report.missing > 0 ? EXIT_INIT_MISSING : EXIT_INIT_TERMINAL;
  const before = { text: configBefore };
  const linear = await trackerStep(deps, configFile, before);
  if (linear === false) return failed;
  // After the steps that can refuse, so a refusal leaves the config as init found it.
  if (ensureDefaults(deps, true)) moveForChiefOfStaff(deps);
  chiefLine(deps, configFile);
  if (!(await bindStep(deps, runner, linear.scope, before.text))) return failed;
  if (!(await schedulerStep(runner, deps))) return failed;
  return exitCodeFor(report.missing, report.loggedIn, report.github);
}

/** The key check of the config's connections, then the first-setup terminal check. */
async function keyStep(deps: CliDeps): Promise<"ok" | "failed" | "terminal"> {
  const keys = keyIo(deps);
  try {
    const step = await ensureKeysStep(deps, keys);
    if (step !== "ok") return step;
    return firstSetupNeedsTerminal(deps, keys) ? "terminal" : "ok";
  } finally {
    keys.close?.();
  }
}

const TRUST_STEP =
  "run `claude` once in the repo directory and accept the trust prompt, then run `devd init` again";

/** Trusts the repo path in Claude's config; this proves the file is writable and covers the worktrees below it. */
async function trustStep(deps: CliDeps): Promise<boolean> {
  const lockDir = join(devdHome(deps.env), "locks");
  mkdirSync(lockDir, { recursive: true });
  const res = await trustWorktree(deps.cwd, {
    configPath: claudeConfigPath(deps.env),
    lockPath: join(lockDir, "claude-config.lock"),
    clock: deps.clock,
  });
  if (res.ok) return true;
  deps.err(
    `devd init: cannot trust the repo path in the Claude config: ${res.error}\n${TRUST_STEP}\n`,
  );
  return false;
}

function exitCodeFor(missing: number, loggedIn: boolean, github: readonly string[]): number {
  if (missing > 0) return EXIT_INIT_MISSING;
  if (!loggedIn) return EXIT_INIT_LOGIN;
  return github.some((l) => !l.startsWith(NOTE)) ? EXIT_INIT_GITHUB : EXIT_OK;
}
