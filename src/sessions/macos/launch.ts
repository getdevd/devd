import type { EffortLevel, LaunchLimits } from "../../core/config.ts";
import { claudeArgs, engineerEnvLoader, secretLoader } from "../claude/launch.ts";
import { tmuxName } from "../claude/pane.ts";
import { registerScript } from "../register-script.ts";
import {
  CREDENTIAL_VARIABLES,
  HOST_SERVER_VARIABLES,
  type SessionSpec,
  sessionEnv,
  VERIFIER_STAGING_VARIABLES,
} from "../runner.ts";
import { sandboxedTarget, sandboxSettings } from "../sandbox-policy.ts";

/** What the sandbox of an Engineer launch is built from. */
export type MacosSandbox = {
  readonly gitFolder: string;
  readonly gitBin: string;
  readonly allowedHosts?: readonly string[];
};

/** The request that starts a session: run() takes it as it is. */
export type MacosLaunchPlan = {
  readonly cmd: "tmux" | "/bin/sh";
  readonly args: string[];
  /** The session environment, in the spawn env of the tmux client. */
  readonly env: Record<string, string>;
  /** The tmux socket name, which is also the session name. */
  readonly handle: string;
  /** As on Linux: the runner writes `content` to `path` (mode 0600); the session reads and removes it. */
  readonly secretFile?: { readonly path: string; readonly content: string };
};

/** The words that start claude in a sandbox: `devd relay`, with the git wrapper folder in front of the PATH of claude only. */
function relayWords(gitBin: string): string[] {
  return ["devd", "relay", "--path-prefix", gitBin, "--", "claude"];
}

/** One word for `sh`, single-quoted. */
const shellWord = (word: string) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/** The `sandbox` settings of one session, or none for a role that gets no sandbox. */
function sandboxOf(spec: SessionSpec, sandbox: MacosSandbox | undefined): Record<string, unknown> {
  if (sandbox === undefined || !sandboxedTarget(spec.target)) return {};
  return sandboxSettings({
    worktree: spec.cwd,
    extraWritable: spec.extraWritable,
    gitFolder: sandbox.gitFolder,
    allowedHosts: sandbox.allowedHosts,
    home: spec.env.HOME,
  });
}

/**
 * Builds the launch of one Claude session on macOS, without starting anything. A tmux
 * server that `new-session -d` forks is reparented to launchd, so it outlives the devd call.
 */
export function macosLaunch(
  spec: SessionSpec,
  opts: {
    readonly sessionId: string;
    readonly model: string;
    readonly resume?: boolean;
    /** The conversation to open or start; the session id when unset, as on Linux. */
    readonly conversationId?: string;
    readonly limits?: LaunchLimits;
    readonly effort?: EffortLevel;
    readonly secretPath?: string;
    /** When set, the process writes its own `pid lstart` line here before it runs claude. */
    readonly membersPath?: string;
    /** Separate PID/start evidence for this launch's existing secret hash. */
    readonly attemptPath?: string;
    /** When set, the tmux client and the server it forks write their stderr to this file. */
    readonly logPath?: string;
    /**
     * The Claude Bash sandbox of an ordinary Engineer: its private git folder, the folder
     * of the git wrapper (first on PATH) and the hosts that add to the default list. Other
     * roles ignore it.
     */
    readonly sandbox?: MacosSandbox;
  },
): MacosLaunchPlan {
  const { sessionId, model } = opts;
  if (spec.secretEnv !== undefined && Object.keys(spec.secretEnv).length > 0)
    throw new Error("a macOS session cannot take verifier secrets");
  const env = sessionEnv(spec, sessionId);
  const sandbox = sandboxOf(spec, opts.sandbox);
  // A sandboxed session reaches devd through `devd relay`, which also puts the git wrapper
  // folder first on the PATH of claude. The launch PATH has no wrapper folder.
  const program =
    opts.sandbox !== undefined && Object.keys(sandbox).length > 0
      ? relayWords(opts.sandbox.gitBin)
      : ["claude"];
  const secretFile =
    spec.secret === undefined || opts.secretPath === undefined
      ? undefined
      : { path: opts.secretPath, content: spec.secret };
  const handle = tmuxName(sessionId);
  const unsets = [
    ...CREDENTIAL_VARIABLES,
    ...VERIFIER_STAGING_VARIABLES.filter((name) => !Object.hasOwn(env, name)),
    ...HOST_SERVER_VARIABLES,
  ].flatMap((name) => ["-u", name]);
  const args = [
    "-L",
    handle,
    "new-session",
    "-d",
    "-s",
    handle,
    "-c",
    spec.cwd,
    "--",
    ...(secretFile === undefined ? [] : secretLoader(secretFile.path)),
    ...(spec.target.role === "engineer" ? engineerEnvLoader() : []),
    ...(opts.membersPath === undefined
      ? ["env", ...unsets, ...program]
      : [
          "sh",
          "-c",
          registerScript(unsets, opts.attemptPath !== undefined, program.map(shellWord).join(" ")),
          "devd-register",
          opts.membersPath,
          ...(opts.attemptPath === undefined ? [] : [opts.attemptPath]),
        ]),
    ...claudeArgs(
      spec,
      opts.conversationId ?? sessionId,
      model,
      opts.resume === true,
      opts.limits,
      opts.effort,
      true,
      sandbox,
    ),
  ];
  const secret = secretFile === undefined ? {} : { secretFile };
  // The server inherits the redirected stderr, so what it prints later lands in the log too.
  if (opts.logPath !== undefined)
    return {
      cmd: "/bin/sh",
      args: ["-c", 'exec tmux "$@" 2>>"$0"', opts.logPath, ...args],
      env,
      handle,
      ...secret,
    };
  return { cmd: "tmux", args, env, handle, ...secret };
}
