import {
  DEFAULT_CHIEF_DISPLAY_NAME,
  EFFORT_LEVELS,
  type EffortLevel,
  type LaunchLimits,
  SKIP_BYPASS_PROMPT,
} from "../../core/config.ts";
import {
  type LaunchPlan,
  linuxInteractiveLaunch,
  MAX_FIRST_MESSAGE_BYTES,
  sessionTempFolder,
} from "../linux-launch.ts";
import { type SessionSpec, type SessionTarget, sessionEnv, sessionName } from "../runner.ts";

export {
  ENGINEER_ENV_FILE,
  engineerEnvLoader,
  type LaunchPlan,
  memoryArgs,
  secretLoader,
  unitCommand,
  unitName,
  WORK_SLICE,
  WORK_SLICE_MAX,
} from "../linux-launch.ts";

/**
 * The permission mode every session runs in. Nothing stops for a prompt: the deny list
 * below and the guard hooks are the limits, and both still apply in this mode.
 */
const PERMISSION_MODE = "bypassPermissions";

/** The deny list as Claude Code rules. The guard hooks check the full list, with context. */
const DENIED_FOR_ALL = [
  "Bash(git push:*)",
  "Bash(gh pr create:*)",
  "Bash(gh pr merge:*)",
  "Bash(git config core.hooksPath:*)",
];

/**
 * The base tools a session loads. Every other built-in tool, skill and hosted connector
 * adds definitions that each turn reads again, and no role text uses them.
 */
const SESSION_TOOLS = ["Bash", "Read", "Edit", "Write"];

/** The tools a spawn added to an Engineer; none for other roles. */
function extraToolsOf(target: SessionTarget): readonly string[] {
  return target.role === "engineer" ? (target.extraTools ?? []) : [];
}

/** The tool that publishes a page as an artifact; only the EM loads it. */
const ARTIFACT_TOOL = "Artifact";

/**
 * The tools a role loads. The TL and EM also get Agent, to run subagents. The EM also gets
 * PushNotification, the one push to the owner's phone, and ToolSearch, which loads that
 * deferred tool. The EM also gets AskUserQuestion, the choice pop-up through which the owner
 * answers an owner need. The EM also gets the artifact tool, to publish the digest page as a
 * private artifact. An Engineer also gets the tools its spawn added.
 */
function sessionTools(target: SessionTarget): string[] {
  if (target.role === "em")
    return [
      ...SESSION_TOOLS,
      "Agent",
      "ToolSearch",
      "PushNotification",
      "AskUserQuestion",
      ARTIFACT_TOOL,
    ];
  // The operator talks to no owner, so it gets no phone push.
  if (target.role === "operator") return [...SESSION_TOOLS, "Agent"];
  return target.role === "tl"
    ? [...SESSION_TOOLS, "Agent"]
    : [...new Set([...SESSION_TOOLS, ...extraToolsOf(target)])];
}

/**
 * Built-in tools that no role text uses. Their definitions would sit in every call's prefix.
 * The EM does use AskUserQuestion, so its default deny list drops that name.
 */
const UNUSED_FOR_ALL = [
  ARTIFACT_TOOL,
  "SendFeedback",
  "Workflow",
  "AskUserQuestion",
  "ScheduleWakeup",
  "ReportFindings",
  "ReadNotifications",
  "ListAgents",
  "Skill",
];

/** The tool names a role starts with denied: the TL keeps Agent, the EM keeps the choice pop-up and the artifact tool. */
function defaultDeniedTools(role: SessionTarget["role"]): string[] {
  const unused =
    role === "em"
      ? UNUSED_FOR_ALL.filter((n) => n !== "AskUserQuestion" && n !== ARTIFACT_TOOL)
      : UNUSED_FOR_ALL;
  return role === "tl" ? [...unused] : [...unused, "Agent"];
}

/**
 * The `--disallowedTools` values: the deny rules, then the role's denied tool names
 * (`limits.deniedTools` when set, else the default). Without a role, only the rules.
 * A name in `allowed` is not denied; the deny rules always stay.
 */
export function disallowedTools(
  role?: SessionTarget["role"],
  limits?: LaunchLimits,
  allowed: readonly string[] = [],
): string[] {
  if (role === undefined) return [...DENIED_FOR_ALL];
  const names = (limits?.deniedTools ?? defaultDeniedTools(role)).filter(
    (name) => !allowed.includes(name),
  );
  return [...new Set([...DENIED_FOR_ALL, ...names])];
}

const EFFORT_VARIABLE = "CLAUDE_CODE_EFFORT_LEVEL";

/**
 * `settings` with the effort level in its `env` block. Other keys and other env entries
 * stay; only CLAUDE_CODE_EFFORT_LEVEL is added or replaced.
 */
export function withEffortSettings(
  settings: Readonly<Record<string, unknown>>,
  effort: EffortLevel,
): Record<string, unknown> {
  const env = settings.env;
  const kept = typeof env === "object" && env !== null && !Array.isArray(env) ? env : {};
  return { ...settings, env: { ...kept, [EFFORT_VARIABLE]: effort } };
}

export function claudeArgs(
  spec: SessionSpec,
  sessionId: string,
  model: string,
  resume: boolean,
  limits: LaunchLimits | undefined,
  effort: EffortLevel | undefined,
  inlineMessage = true,
  /** Claude Code settings of this one session, such as the sandbox; they share the one `--settings` value. */
  extraSettings: Readonly<Record<string, unknown>> = {},
): string[] {
  const withEffort =
    effort === undefined ? extraSettings : withEffortSettings(extraSettings, effort);
  // With the user's yes, Claude starts in bypass permissions mode without its warning screen.
  const bypass = limits?.bypassAccepted === true;
  const settings = bypass ? { ...withEffort, [SKIP_BYPASS_PROMPT]: true } : withEffort;
  const hasSettings = Object.keys(settings).length > 0;
  // Only the chief of staff gets a chosen name; devd still calls the session `em`.
  const baseName =
    spec.target.role === "em"
      ? (limits?.chiefName ?? DEFAULT_CHIEF_DISPLAY_NAME)
      : sessionName(spec.target);
  const shown = spec.testSession === true ? `test-${baseName}` : baseName;
  const args = [
    resume ? "--resume" : "--session-id",
    sessionId,
    // Resumes must load the current role file rather than Claude's original prompt snapshot.
    ...(resume ? ["--system-prompt-snapshot", "off"] : []),
    "--remote-control",
    shown,
    ...(spec.target.role === "em" ? ["--name", shown] : []),
    "--model",
    model,
    ...(effort === undefined ? [] : ["--effort", effort]),
    ...(hasSettings ? ["--settings", JSON.stringify(settings)] : []),
    ...(limits?.contextTokens === undefined ? [] : ["--autocompact", String(limits.contextTokens)]),
    "--permission-mode",
    PERMISSION_MODE,
    "--allow-dangerously-skip-permissions",
    "--append-system-prompt-file",
    spec.rolePromptFile,
    "--disallowedTools",
    ...disallowedTools(spec.target.role, limits, [
      ...extraToolsOf(spec.target),
      ...(spec.target.role === "em" ? [ARTIFACT_TOOL] : []),
    ]),
    "--tools",
    ...sessionTools(spec.target),
    "--disable-slash-commands",
    "--strict-mcp-config",
  ];
  if (Object.keys(spec.tools.mcpServers).length > 0)
    args.push("--mcp-config", JSON.stringify({ mcpServers: spec.tools.mcpServers }));
  if (spec.tools.allowedTools.length > 0) args.push("--allowedTools", ...spec.tools.allowedTools);
  // `--` ends the list flags above, so the first message is never read as a tool name.
  // With a message file, `messageLoader` appends the message after the `--`.
  args.push("--", ...(inlineMessage ? [spec.firstMessage] : []));
  return args;
}

/**
 * Builds the launch of one Claude session, without starting anything. The session is
 * a transient `systemd-run --user` unit, so it outlives the devd call and nobody opens
 * a terminal. Interactive claude needs a terminal: the unit hosts a detached tmux
 * session on its own server socket (Type=forking: the unit lives while that server
 * does). Only the session environment's allowlisted, non-secret variables reach the unit,
 * by name, so no value appears in a command line; the unit stores them, and
 * `systemctl show` prints them. `env -u` drops the credential variables again in case
 * the user manager has them. With `resume`, claude continues the conversation with this
 * session id (`--resume`, same id and transcript), and `firstMessage` is the next message.
 */
export function claudeLaunch(
  spec: SessionSpec,
  opts: {
    readonly sessionId: string;
    readonly model: string;
    readonly resume?: boolean;
    readonly limits?: LaunchLimits;
    /** The role's effort level; unset: no effort flag, env or setting. */
    readonly effort?: EffortLevel;
    /** The Claude conversation id for `--session-id` or `--resume`; unset: `sessionId`. */
    readonly conversationId?: string | undefined;
    /** Where the runner puts the session's secret; used with `spec.secret`. */
    readonly secretPath?: string;
    /** Where the runner puts the first message; unset: the message is an argument. */
    readonly messagePath?: string;
    /** Default: this machine's platform. Memory limits are set on Linux only. */
    readonly platform?: string;
  },
): LaunchPlan {
  const { sessionId, model } = opts;
  if (Buffer.byteLength(spec.firstMessage) > MAX_FIRST_MESSAGE_BYTES)
    throw new Error(
      `first message is over the limit of ${MAX_FIRST_MESSAGE_BYTES} bytes (one argument holds at most 131072)`,
    );
  // The config check refuses a bad level first; this stops one from reaching the command line.
  if (opts.effort !== undefined && !EFFORT_LEVELS.includes(opts.effort))
    throw new Error(`effort must be one of ${EFFORT_LEVELS.join(", ")}`);
  const env = sessionEnv(spec, sessionId);
  if (opts.limits?.autocompactPercent !== undefined)
    env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(opts.limits.autocompactPercent);
  if (opts.effort !== undefined) env[EFFORT_VARIABLE] = opts.effort;
  const claude = [
    "claude",
    ...claudeArgs(
      spec,
      opts.conversationId ?? sessionId,
      model,
      opts.resume === true,
      opts.limits,
      opts.effort,
      opts.messagePath === undefined,
    ),
  ];
  sessionTempFolder(spec, env);
  return linuxInteractiveLaunch(spec, claude, env, opts);
}
