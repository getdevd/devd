import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { type Config, devdHome, REVIEW_KINDS, reviewersOf } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { Store } from "../core/store.ts";

type Env = Readonly<Record<string, string | undefined>>;
type Deps = { readonly clock: Clock; readonly logger: Logger };

export const Tool = z.enum(["git", "gh", "claude", "codex", "shellcheck", "gitleaks"]);
export type Tool = z.infer<typeof Tool>;
export const TOOLS = Tool.options;
/**
 * The names of the machine needs that apply to every VM, read from the store without creating
 * or migrating it. A store that is missing, older or unreadable holds the seeded list: every tool.
 */
function allVmNames(path: string, clock: Clock): readonly string[] {
  try {
    const opened = Store.openReadOnly(path, clock);
    if (!opened.ok) return TOOLS;
    try {
      return opened.value
        .listMachineNeeds()
        .filter((n) => n.machines === "all")
        .map((n) => n.name);
    } finally {
      opened.value.close();
    }
  } catch {
    return TOOLS;
  }
}

const codexReviews = (config: Pick<Config, "review_tool" | "review_model" | "reviewers">) =>
  REVIEW_KINDS.some((kind) => reviewersOf(config, kind)[0]?.tool === "codex");

/**
 * Whether devd prints and records Codex: a first reviewer is codex, or `engineer_runners.codex`
 * is set. It decides only what is shown and stored; a start is admitted by `toolsNeededOf`.
 */
export function codexConfigured(
  config: Pick<Config, "review_tool" | "review_model" | "reviewers" | "engineer_runners">,
): boolean {
  return codexReviews(config) || config.engineer_runners?.codex !== undefined;
}

/**
 * The tools a machine needs: the tool names of the needs table that apply to every VM, except
 * codex unless the first reviewer of some review kind is codex. A tool that is only a fallback
 * is a note, not a need. The coder is always claude. An unreadable table needs every tool.
 */
export function toolsNeededOf(
  config: Pick<Config, "review_tool" | "review_model" | "reviewers" | "db_path">,
  env: Env,
  clock: Clock,
): readonly Tool[] {
  const codex = codexReviews(config);
  const names = allVmNames(config.db_path ?? join(devdHome(env), "devd.db"), clock);
  return TOOLS.filter((t) => names.includes(t) && (t !== "codex" || codex));
}
/** `broken`: the tool is on PATH, but `<tool> --version` hung, failed or printed no version. */
export type Presence = "found" | "missing" | "broken";

/** What the machine checks ask the host. Tests pass a fake. */
export type MachineProbe = {
  readonly platform: string;
  readonly user: string;
  /** The logical cores, from `os.availableParallelism()`. */
  readonly cores: number;
  /** The memory in GiB, from `os.totalmem()`. */
  readonly memory_gib: number;
  readonly claudeInstalled: (env: Env, deps: Deps) => Promise<boolean>;
  readonly claudeLoggedIn: (env: Env, deps: Deps) => Promise<boolean>;
  /** The output of `loginctl show-user <user> --property=Linger`, or null when it failed. */
  readonly linger: (user: string, deps: Deps) => Promise<string | null>;
  /**
   * The size in bytes of `<home>/.claude/.credentials.json`, from a stat call alone, or null
   * when the file is missing. Any other stat error throws. It never reads the content.
   */
  readonly credentialsSize: (home: string) => number | null;
  /** The bytes free for this user on the filesystem that holds `path`, or null when it could not be read. */
  readonly freeDiskBytes: (path: string) => number | null;
  /** `bun --version`, with the program and its environment taken from `env`. */
  readonly bunVersion: (env: Env, deps: Deps) => Promise<VersionProbe>;
  /**
   * The sandbox tools on `env`'s PATH; `bwrap` runs from there with `env` as its whole
   * environment.
   */
  readonly sandboxHost: (
    env: Env,
    deps: Deps,
  ) => Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly missing: readonly { what: string; fix: string }[] }
  >;
  /** `<tool> --version` of a tool on `env`'s PATH, with `env` as its whole environment. */
  readonly toolVersion: (tool: string, env: Env, deps: Deps) => Promise<VersionProbe>;
  /** `devd --version`, as `detach` runs devd: the one on `env`'s PATH, in `env`'s HOME. */
  readonly devdVersion: (env: Env, deps: Deps) => Promise<VersionProbe>;
};

/** What a version probe saw: the exit code (null when nothing ran) and the output or the reason. */
export type VersionProbe = { readonly exitCode: number | null; readonly output: string };

export type MachineDeps = Deps & {
  readonly env: Env;
  readonly which: (command: string, path: string) => string | null;
  readonly probe: MachineProbe;
  /** The running devd's version; default: this binary's. Tests inject one. */
  readonly version?: string | undefined;
  /** Called with each tool report that a start check reads; the spawn path records broken tools here. */
  readonly onToolReport?:
    | ((tools: Record<Tool, Presence>, broken: BrokenTools) => void)
    | undefined;
};

/** Why each broken tool is broken: the probe's output. */
export type BrokenTools = Partial<Record<Tool, string>>;

/** The reason a `--version` probe shows a broken tool, or null when it passed. */
function brokenReason(tool: string, v: VersionProbe): string | null {
  if (v.exitCode === null) return v.output || `${tool} --version did not run`;
  if (v.exitCode !== 0) return `${tool} --version exited ${v.exitCode}: ${v.output}`;
  return /\d+\.\d+/.test(v.output) ? null : `${tool} --version printed no version: ${v.output}`;
}

/**
 * Checks each tool by PATH lookup, then by `<tool> --version` with the probe's time limit
 * (claude by `claudeInstalled`), and starts `claude auth status` when claude passes. A tool
 * that is on PATH and fails the probe is `broken`, and `broken` says why.
 */
export async function toolReport(
  deps: MachineDeps,
  checkClaude = true,
): Promise<{ tools: Record<Tool, Presence>; loggedIn: boolean; broken: BrokenTools }> {
  const path = deps.env.PATH ?? "";
  const onPath = (cmd: string): boolean => deps.which(cmd, path) !== null;
  const broken: BrokenTools = {};
  const checked = async (tool: Exclude<Tool, "claude">): Promise<Presence> => {
    if (!onPath(tool)) return "missing";
    const reason = brokenReason(tool, await deps.probe.toolVersion(tool, deps.env, deps));
    if (reason === null) return "found";
    broken[tool] = reason;
    return "broken";
  };
  const claude = async (): Promise<Presence> => {
    if (!checkClaude || !onPath("claude")) return "missing";
    if (await deps.probe.claudeInstalled(deps.env, deps)) return "found";
    // On PATH, but `claude --version` hung, failed or printed no version.
    broken.claude = "claude --version hung, failed or printed no version";
    return "broken";
  };
  const claudeState = await claude();
  const [git, gh, codex, shellcheck, gitleaks] = await Promise.all([
    checked("git"),
    checked("gh"),
    checked("codex"),
    checked("shellcheck"),
    checked("gitleaks"),
  ]);
  const tools: Record<Tool, Presence> = {
    git,
    gh,
    claude: claudeState,
    codex,
    shellcheck,
    gitleaks,
  };
  const loggedIn = tools.claude === "found" && (await deps.probe.claudeLoggedIn(deps.env, deps));
  return { tools, loggedIn, broken };
}

export type LingerCheck = {
  readonly state: "ok" | "fail" | "skipped";
  readonly user: string;
  readonly detail: string;
};

/**
 * Whether the user's systemd manager outlives the SSH login. Without linger the manager
 * stops at logout and takes every session with it. Only Linux with `loginctl` is checked.
 */
export async function lingerCheck(deps: MachineDeps): Promise<LingerCheck> {
  const { probe } = deps;
  const user = probe.user;
  if (probe.platform !== "linux")
    return { state: "skipped", user, detail: `not checked on ${probe.platform}` };
  if (deps.which("loginctl", deps.env.PATH ?? "") === null)
    return { state: "skipped", user, detail: "loginctl is not on PATH" };
  const out = await probe.linger(user, deps);
  if (out === null) return { state: "fail", user, detail: `loginctl show-user ${user} failed` };
  return out.trim() === "Linger=yes"
    ? { state: "ok", user, detail: "Linger=yes" }
    : { state: "fail", user, detail: out.trim() || "no Linger value" };
}
