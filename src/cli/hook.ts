import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  devdHome,
  engineerWritablePaths,
  loadConfig,
  reservedWritablePaths,
} from "../core/config.ts";
import { JsonlFileLogger, type Logger } from "../core/log.ts";
import { run } from "../core/run.ts";
import { SessionRole } from "../core/store.ts";
import {
  bashCommand,
  editPath,
  parseHookInput,
  patchPaths,
} from "../sessions/claude/hook-input.ts";
import { checkBash, checkEdit, type Decision } from "../sessions/guard.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { choiceDecision, choiceHook } from "./hook-choice.ts";
import { codexHook } from "./hook-codex.ts";
import { sessionStartHook } from "./hook-decisions.ts";
import { cardTextReader, instanceDescriber } from "./hook-gcloud.ts";
import { promptHook, stopHook } from "./hook-messages.ts";

/** Claude Code hook events the plugin may route to `devd hook <event>`. */
const HookEvent = z.enum([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "Notification",
  "Stop",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "SessionEnd",
]);

/** The guard hooks: PreToolUse for Bash, and for Edit and Write. */
const GuardHook = z.enum(["pre-bash", "pre-edit"]);
type GuardHook = z.infer<typeof GuardHook>;

const CodexEvents = z.object({
  "codex-session-start": z.literal("SessionStart"),
  "codex-prompt-submit": z.literal("UserPromptSubmit"),
  "codex-stop": z.literal("Stop"),
});
const CodexEvent = CodexEvents.keyof();

const Hook = z.union([HookEvent, GuardHook, CodexEvent, z.literal("codex-pre-tool")]);

/** Claude Code blocks the tool call when a PreToolUse hook exits 2, and shows its stderr. */
const EXIT_BLOCK = 2;

const ALLOW: Decision = { allow: true };

/** The branch checked out in `dir` and the default branch (origin's HEAD, else main). */
async function branches(dir: string, deps: CliDeps, logger: Logger) {
  const git = async (args: readonly string[]) => {
    const res = await run(
      {
        cmd: "git",
        args: ["-C", dir, ...args],
        purpose: "hook: read branches",
        timeoutMs: 5_000,
      },
      { clock: deps.clock, logger },
    );
    return res.ok && res.value.exitCode === 0 ? res.value.stdout.trim() : "";
  };
  const current = await git(["branch", "--show-current"]);
  const origin = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  return { current: current || null, default: origin.replace(/^origin\//, "") || "main" };
}

/**
 * Applies a guard to one tool call. Only sessions devd started (DEVD_SESSION_ID set) are
 * guarded; there, input the guard cannot read is denied rather than let through.
 */
async function guard(
  hook: GuardHook,
  deps: CliDeps,
  logger: Logger,
  config: Config | null,
): Promise<Decision> {
  if ((deps.env.DEVD_SESSION_ID ?? "") === "") return ALLOW;
  const role = SessionRole.safeParse(deps.env.DEVD_ROLE);
  if (!role.success) return { allow: false, reason: "DEVD_ROLE is not a devd role" };
  const input = parseHookInput(await deps.readStdin());
  if (!input.ok) return { allow: false, reason: input.error };
  const { cwd } = input.value;
  if (hook === "pre-bash") {
    const command = bashCommand(input.value);
    if (!command.ok) return { allow: false, reason: command.error };
    return checkBash(command.value, {
      role: role.data,
      env: deps.env,
      cwd,
      branches: (dir) => branches(dir, deps, logger),
      readCardText: cardTextReader(deps),
      describeInstance: instanceDescriber(deps, logger),
    });
  }
  const path = editPath(input.value);
  if (!path.ok) return { allow: false, reason: path.error };
  return editDecision(path.value, cwd, deps, config);
}

/** Whether the session may write `path`: inside its worktree, or a path the project lets it write. */
function editDecision(path: string, cwd: string, deps: CliDeps, config: Config | null): Decision {
  const role = SessionRole.safeParse(deps.env.DEVD_ROLE);
  if (!role.success) return { allow: false, reason: "DEVD_ROLE is not a devd role" };
  const worktree = deps.env.DEVD_WORKTREE;
  return checkEdit(path, {
    role: role.data,
    cwd,
    worktree: worktree === undefined || worktree === "" ? null : worktree,
    worktrees: deps.env.DEVD_WORKTREES,
    writable:
      config === null ? [] : engineerWritablePaths(config, role.data, deps.env.DEVD_PROJECT),
    reserved: config === null ? [] : reservedWritablePaths(config),
  });
}

/**
 * A Codex session may use the guarded shell. An ordinary Codex Engineer, marked so by the devd
 * that launched it, may also use `apply_patch` on files inside its worktree. A session without the
 * marker (a verifier, or one started before the marker existed) has the shell only.
 */
async function codexPreTool(
  deps: CliDeps,
  logger: Logger,
  config: Config | null,
): Promise<Decision> {
  const body = await deps.readStdin();
  const input = parseHookInput(body);
  if (!input.ok) return { allow: false, reason: input.error };
  if (!deps.env.DEVD_SESSION_ID || deps.env.DEVD_ROLE !== "engineer")
    return { allow: false, reason: "missing worker session identity" };
  if (input.value.hook_event_name !== "PreToolUse")
    return { allow: false, reason: "the Codex session may use only the guarded shell" };
  if (input.value.tool_name === "apply_patch" && deps.env.DEVD_CODEX_ENGINEER === "1") {
    const paths = patchPaths(input.value);
    if (!paths.ok) return { allow: false, reason: paths.error };
    for (const path of paths.value) {
      const decision = editDecision(path, input.value.cwd, deps, config);
      if (!decision.allow) return decision;
    }
    return ALLOW;
  }
  if (input.value.tool_name !== "Bash")
    return { allow: false, reason: "the Codex session may use only the guarded shell" };
  return guard("pre-bash", { ...deps, readStdin: async () => body }, logger, config);
}

/** The EM's choice pop-up may not hold a devd command. Other tools and roles pass. */
async function choicePreTool(deps: CliDeps): Promise<Decision> {
  if (deps.env.DEVD_ROLE !== "em" || (deps.env.DEVD_SESSION_ID ?? "") === "") return ALLOW;
  const input = parseHookInput(await deps.readStdin());
  if (!input.ok) return ALLOW;
  return choiceDecision(input.value.tool_name, input.value.tool_input, deps.env.DEVD_ROLE);
}

async function guardDecision(
  hook: string,
  deps: CliDeps,
  logger: Logger,
  config: Config | null,
): Promise<Decision> {
  if (hook === "codex-pre-tool") return codexPreTool(deps, logger, config);
  if (hook === "PreToolUse") return choicePreTool(deps);
  const guarded = GuardHook.safeParse(hook);
  return guarded.success ? guard(guarded.data, deps, logger, config) : ALLOW;
}

/**
 * The hook entry point. `pre-bash` and `pre-edit` apply the deny list; `Stop` and `UserPromptSubmit` report session state; `SessionStart` prints the owner's standing decisions to an EM or TL; every other known
 * event is allowed (exit 0). Each call is logged with its duration. An unknown event
 * exits 2 with a message.
 */
export async function hookCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const started = deps.clock.now();
  const parsed = Hook.safeParse(args[0]);
  if (!parsed.success || args.length !== 1) {
    const known = [...HookEvent.options, ...GuardHook.options, ...CodexEvent.options].join(", ");
    deps.err(`devd hook: expected one event, one of: ${known}\n`);
    return EXIT_USAGE;
  }
  const codex = CodexEvent.safeParse(parsed.data);
  if (codex.success) return codexHook(CodexEvents.shape[codex.data].value, deps);
  const home = devdHome(deps.env);
  // A broken config must not stop the guards: the log then goes to the default path.
  const config = loadConfig(join(home, "config.json"));
  const logPath = (config.ok ? config.value.log_path : undefined) ?? join(home, "devd.log");
  const logger = new JsonlFileLogger(logPath, deps.clock);
  const hook = parsed.data;
  const decision = await guardDecision(hook, deps, logger, config.ok ? config.value : null);
  if (hook === "Stop") await stopHook(deps);
  if (hook === "UserPromptSubmit") await promptHook(deps);
  if (hook === "PostToolUse") await choiceHook(deps);
  const start = hook === "SessionStart" ? await sessionStartHook(deps) : null;
  logger.log({
    kind: "hook",
    hook,
    ...(start === null ? {} : { source: start.source, decisions_chars: start.chars }),
    decision: decision.allow ? "allow" : "deny",
    session_id: deps.env.DEVD_SESSION_ID ?? null,
    duration_ms: deps.clock.now() - started,
  });
  if (decision.allow) return EXIT_OK;
  deps.err(`devd guard: ${decision.reason}\n`);
  return EXIT_BLOCK;
}
