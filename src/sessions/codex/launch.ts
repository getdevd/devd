import { join } from "node:path";
import {
  type Config,
  type EffortLevel,
  type LaunchLimits,
  launchEffortFor,
  launchLimits,
} from "../../core/config.ts";
import {
  type LaunchPlan,
  linuxInteractiveLaunch,
  MAX_FIRST_MESSAGE_BYTES,
  sessionTempFolder,
} from "../linux-launch.ts";
import { type SessionSpec, sessionEnv } from "../runner.ts";

const LOGIN_OVERRIDES = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "OPENAI_BASE_URL",
];

/** Shared tool and effort settings Codex cannot enforce; HQ and the worker each check them. */
function unsupportedCodexLimits(
  limits: LaunchLimits | undefined,
  effort: EffortLevel | undefined,
): string[] {
  const unsupported: string[] = [];
  if ((limits?.deniedTools?.length ?? 0) > 0) unsupported.push("sessions.engineer.denied_tools");
  if (effort !== undefined) unsupported.push("effort.engineer");
  return unsupported;
}

/** The refusal text for unsupported settings, or null when there are none. */
export function codexSettingsRefusal(unsupported: readonly string[]): string | null {
  return unsupported.length === 0
    ? null
    : `Codex Engineer cannot enforce these configured settings: ${unsupported.join(", ")}`;
}

/**
 * Why HQ's own settings cannot reach a Codex Engineer, or null. A remote worker reads its own
 * config, so HQ names a setting that Codex cannot enforce before it sends a start or a resume.
 * A verifier or a tester is not an ordinary Engineer: its start and resume are never refused here.
 */
export function codexConfigRefusal(
  config: Pick<Config, "sessions" | "effort">,
  store: Parameters<typeof launchEffortFor>[1],
  target: {
    readonly card: string;
    readonly runner: string | undefined;
    readonly verifier?: boolean | undefined;
    readonly tester?: boolean | undefined;
  },
): string | null {
  if (target.runner !== "codex" || target.verifier === true || target.tester === true) return null;
  return codexSettingsRefusal(
    unsupportedCodexLimits(
      launchLimits(config, "engineer"),
      launchEffortFor(config, store)("engineer", { role: "engineer", card: target.card }),
    ),
  );
}

/** Settings the shared Engineer path cannot yet enforce in Codex. */
export function unsupportedCodexSettings(
  spec: SessionSpec,
  limits: LaunchLimits | undefined,
  effort: EffortLevel | undefined,
): string[] {
  const unsupported = unsupportedCodexLimits(limits, effort);
  if (spec.tools.allowedTools.length > 0) unsupported.push("allowed tools");
  if (spec.target.role === "engineer" && (spec.target.extraTools?.length ?? 0) > 0)
    unsupported.push("extra tools");
  if (Object.keys(spec.tools.mcpServers).length > 0) unsupported.push("configured tool servers");
  if ((spec.worktrees?.length ?? 0) > 1) unsupported.push("multiple worktree roots");
  return unsupported;
}

export const CODEX_ENGINEER_PROFILE = "devd_engineer";

/** Only the assigned checkout, its private staging and its session temp folder are writable. */
export function codexPermissionSettings(
  network: boolean,
  directory?: string,
  temp?: string,
  readOnly?: string,
): string[] {
  const roots = ['"/"="read"', '":workspace_roots"="write"'];
  if (directory !== undefined) roots.push(`${JSON.stringify(directory)}="write"`);
  if (temp !== undefined) roots.push(`${JSON.stringify(temp)}="write"`);
  // The worktree `.git` file names the private git folder, so a session must not rewrite it.
  if (readOnly !== undefined) roots.push(`${JSON.stringify(readOnly)}="read"`);
  return [
    "-c",
    `default_permissions="${CODEX_ENGINEER_PROFILE}"`,
    "-c",
    `permissions.${CODEX_ENGINEER_PROFILE}.filesystem={${roots.join(",")}}`,
    "-c",
    `permissions.${CODEX_ENGINEER_PROFILE}.network.enabled=${network}`,
  ];
}

function codexContextArgs(target: SessionSpec["target"], context: LaunchLimits["codex"]): string[] {
  if (target.role !== "engineer" || target.verifier || target.tester || context === undefined)
    return [];
  return [
    ...(context.context_tokens === undefined
      ? []
      : ["-c", `model_context_window=${context.context_tokens}`]),
    ...(context.autocompact_tokens === undefined
      ? []
      : ["-c", `model_auto_compact_token_limit=${context.autocompact_tokens}`]),
  ];
}

/** The words that start Codex: on macOS behind `devd relay`, else the Linux relay or Codex itself. */
function codexProgram(
  spec: SessionSpec,
  opts: {
    readonly staging?: { readonly bin: string } | undefined;
    readonly networkAccess?: boolean | undefined;
  },
  mac: boolean,
): string[] {
  if (mac)
    return opts.staging === undefined
      ? ["codex"]
      : ["devd", "relay", "--path-prefix", opts.staging.bin, "--", "codex"];
  return opts.staging && spec.secret && !opts.networkAccess ? ["devd", "codex-relay"] : ["codex"];
}

/** Builds a Codex Engineer command for the shared Linux supervisor. */
export function codexLaunch(
  spec: SessionSpec,
  opts: {
    readonly sessionId: string;
    readonly model: string;
    readonly context?: LaunchLimits["codex"];
    readonly roleInstructions: string;
    readonly nativeSessionId?: string | undefined;
    readonly codexHome?: string;
    readonly staging?: { readonly bin: string; readonly directory: string };
    readonly networkAccess?: boolean;
    readonly secretPath?: string;
    readonly messagePath?: string;
    /** Where the role is written for the unit to read; without it the role is in the command. */
    readonly instructionsPath?: string;
    readonly platform?: string;
    /** macOS: the session registers its pid in these files before it runs. */
    readonly register?: { readonly members: string; readonly attempt?: string };
  },
): LaunchPlan & { readonly permissionSettings?: string[] } {
  if (spec.target.role !== "engineer") throw new Error("Codex is available only for Engineers");
  if (Buffer.byteLength(spec.firstMessage) > MAX_FIRST_MESSAGE_BYTES)
    throw new Error(`first message is over the limit of ${MAX_FIRST_MESSAGE_BYTES} bytes`);

  const setting = `developer_instructions=${JSON.stringify(opts.roleInstructions)}`;
  if (Buffer.byteLength(setting) > MAX_FIRST_MESSAGE_BYTES)
    throw new Error(`role instructions are over the limit of ${MAX_FIRST_MESSAGE_BYTES} bytes`);
  const mac = opts.platform === "darwin";
  const env = sessionEnv(spec, opts.sessionId);
  if (opts.staging !== undefined && !mac) {
    env.PATH = `${opts.staging.bin}:${env.PATH}`;
  }
  const temp = sessionTempFolder(spec, env);
  if (opts.codexHome !== undefined) env.CODEX_HOME = opts.codexHome;
  const permissions = codexPermissionSettings(
    opts.networkAccess === true,
    opts.staging?.directory,
    temp,
    mac ? join(spec.cwd, ".git") : undefined,
  );
  const command = [
    ...codexProgram(spec, opts, mac),
    "--no-daemon",
    "--enable",
    "hooks",
    "--disable",
    "multi_agent",
    "--no-alt-screen",
    ...permissions,
    "--ask-for-approval",
    "never",
    "--model",
    opts.model,
    "-c",
    opts.instructionsPath === undefined ? setting : "",
    ...codexContextArgs(spec.target, opts.context),
    ...(opts.nativeSessionId === undefined ? [] : ["resume", opts.nativeSessionId]),
    "--",
    ...(opts.messagePath === undefined && spec.firstMessage !== "" ? [spec.firstMessage] : []),
  ];
  const roleIndex = command.indexOf("--model") + 3;
  const plan = linuxInteractiveLaunch(spec, command, env, {
    ...opts,
    ...(opts.instructionsPath === undefined
      ? {}
      : { instructions: { path: opts.instructionsPath, index: roleIndex, content: setting } }),
    unsetVariables:
      opts.codexHome === undefined ? [...LOGIN_OVERRIDES, "CODEX_HOME"] : LOGIN_OVERRIDES,
  });
  // macOS probes the sandbox with the exact settings of this launch.
  return mac ? { ...plan, permissionSettings: permissions } : plan;
}
