import { devdTemp } from "../core/devd-temp.ts";
import { SECRET_NAMES_VARIABLE } from "../core/verifier-secrets.ts";
import { registerScript } from "./register-script.ts";
import {
  CODEX_ENGINEER_VARIABLE,
  CODEX_VERIFIER_VARIABLE,
  CREDENTIAL_VARIABLES,
  HOST_SERVER_VARIABLES,
  PASSED_NAMES,
  type SessionSpec,
  type SessionTarget,
  sessionName,
  VERIFIER_STAGING_VARIABLES,
} from "./runner.ts";
import { SESSION_SECRET_VARIABLE } from "./secret.ts";

/**
 * Runs the rest of the command with the variables of a file of `NAME base64-value` lines set,
 * then removes the file. The path is the only argument, so no value is on a command line.
 */
export function varsLoader(path: string): string[] {
  return [
    "sh",
    "-c",
    `while read -r n v; do x=$(printf %s "$v" | base64 -d; printf x) || exit 1; export "$n=\${x%x}"; done < "$1" && rm -f "$1" && shift && exec "$@"`,
    "devd-vars",
    path,
  ];
}

/** The file of the spec's `secretEnv`, beside the secret file; none without values. */
function varsFileOf(
  spec: SessionSpec,
  secretPath: string | undefined,
): { readonly path: string; readonly content: string } | undefined {
  const values = spec.secretEnv ?? {};
  if (Object.keys(values).length === 0) return undefined;
  if (secretPath === undefined)
    throw new Error("a session with secret variables needs a secret file path");
  return { path: `${secretPath}.vars`, content: varsContent(values) };
}

/** The content of the file `varsLoader` reads. */
function varsContent(values: Readonly<Record<string, string>>): string {
  const names = `${SECRET_NAMES_VARIABLE} ${Buffer.from(Object.keys(values).join(","), "utf8").toString("base64")}\n`;
  return (
    names +
    Object.entries(values)
      .map(([name, value]) => `${name} ${Buffer.from(value, "utf8").toString("base64")}\n`)
      .join("")
  );
}

/**
 * Runs the rest of the command with `DEVD_SESSION_SECRET` read from a file, which it removes.
 * The path is the only argument, so no secret is on a command line.
 */
export function secretLoader(path: string): string[] {
  return [
    "sh",
    "-c",
    `${SESSION_SECRET_VARIABLE}=$(cat "$1") && rm -f "$1" && export ${SESSION_SECRET_VARIABLE} && shift && exec "$@"`,
    "devd-secret",
    path,
  ];
}

/**
 * Runs `argv` with the content of the file at `path` as its last argument, then removes
 * the file. The path is the only word on the command line, so the prompt's length does
 * not count against tmux's command limit. Bytes are kept exactly, trailing newlines too.
 * A file that cannot be read stops the launch.
 */
function messageLoader(path: string, argv: readonly string[]): string[] {
  return [
    "sh",
    "-c",
    `f=$1 && shift && m=$(cat "$f" && printf x) && rm -f "$f" && m=\${m%x} && exec "$@" "$m"`,
    "devd-message",
    path,
    ...argv,
  ];
}

/**
 * Runs `argv` with the content of each file in `words` in place of the word at its index
 * (`argv` holds an empty word there), then removes every file. The paths are the only
 * words on the command line, so the text's length does not count against tmux's command
 * limit. Bytes are kept exactly, trailing newlines too. A file that cannot be read stops
 * the launch, after all the files are removed.
 */
function fileWordLoader(
  words: readonly { readonly path: string; readonly index: number }[],
  argv: readonly string[],
): string[] {
  const paths = words.map((_, i) => `"$${i + 1}"`).join(" ");
  const script = [
    "DEVD_E=",
    ...words.map((_, i) => `DEVD_V${i}=$(cat "$${i + 1}" && printf x) || DEVD_E=1`),
    `rm -f -- ${paths}`,
    '[ -z "$DEVD_E" ] || exit 1',
    ...words.map((_, i) => `DEVD_V${i}=\${DEVD_V${i}%x}`),
    `shift ${words.length}`,
    "DEVD_I=0",
    "for a; do DEVD_I=$((DEVD_I + 1)); case $DEVD_I in",
    ...words.map((w, i) => `${w.index + 1}) a=$DEVD_V${i} ;;`),
    'esac; set -- "$@" "$a"; done',
    'shift "$DEVD_I"',
    'exec "$@"',
  ].join("\n");
  return ["sh", "-c", script, "devd-files", ...words.map((w) => w.path), ...argv];
}

/** The most bytes of first message: Linux caps one argument at 131072 bytes. */
export const MAX_FIRST_MESSAGE_BYTES = 120000;

/** The optional file, under the home of the session's user, that `engineerEnvLoader` reads. */
export const ENGINEER_ENV_FILE = ".devd/engineer.env";

/**
 * Runs the rest of the command with the variables of `$HOME/.devd/engineer.env` added. The
 * file is read when the session starts, so no value is on a command line or in the unit.
 * It is used only when it is a regular file of this user that group and others cannot
 * write. A line is `NAME=value` or `export NAME=value`; the value is literal text. A
 * `DEVD_*` name, a credential, a name devd passes itself, `COMPOSE_PROJECT_NAME` and a name already set are skipped.
 */
export function engineerEnvLoader(): string[] {
  const reserved = [...CREDENTIAL_VARIABLES, ...PASSED_NAMES, "COMPOSE_PROJECT_NAME"].join("|");
  // The script's own variables start with DEVD_, so the file cannot name them. DEVD_EK
  // holds the names of the environment at the start, one per line: a name in it is already
  // set, and the last line of a name in the file wins. A value goes into the environment by
  // `export` only, never into a command's words. Each line is tried in a subshell first: a
  // name this shell cannot hold with the value unchanged (a read-only or computed one) is
  // skipped there, so it cannot stop the launch.
  const script = [
    `DEVD_EF="$HOME/${ENGINEER_ENV_FILE}"`,
    "DEVD_NL='\n'",
    "DEVD_EK=$(awk 'BEGIN { for (k in ENVIRON) print k }') || DEVD_EK=",
    'case $(ls -ld "$DEVD_EF" 2>/dev/null) in',
    "-????w*|-???????w*) ;;",
    '-*) if [ -n "$DEVD_EK" ] && [ -O "$DEVD_EF" ] && [ -r "$DEVD_EF" ]; then',
    'while IFS= read -r DEVD_EL || [ -n "$DEVD_EL" ]; do',
    `case $DEVD_EL in 'export '*) DEVD_EL=\${DEVD_EL#export } ;; esac`,
    "case $DEVD_EL in '#'*) continue ;; *=*) ;; *) continue ;; esac",
    `DEVD_EN=\${DEVD_EL%%=*}`,
    `DEVD_EL=\${DEVD_EL#*=}`,
    `case $DEVD_EN in ''|[!A-Za-z_]*|*[!A-Za-z0-9_]*|DEVD_*|${reserved}) continue ;; esac`,
    'case $DEVD_NL$DEVD_EK$DEVD_NL in *"$DEVD_NL$DEVD_EN$DEVD_NL"*) continue ;; esac',
    `DEVD_ET=$( (export "$DEVD_EN=$DEVD_EL" && awk -v n="$DEVD_EN" 'BEGIN { print ENVIRON[n] }') 2>/dev/null; echo x)`,
    '[ "$DEVD_ET" = "$DEVD_EL$DEVD_NL"x ] || continue',
    'export "$DEVD_EN=$DEVD_EL"',
    'done < "$DEVD_EF"',
    "fi ;;",
    "esac",
    'exec "$@"',
  ].join("\n");
  return ["sh", "-c", script, "devd-engineer-env"];
}

/**
 * The words of a command as `systemd-run` takes them. systemd replaces `${NAME}`, and a word
 * that is `$NAME`, with the unit's variable before it runs the command; `$$` gives one `$`.
 * So each `$` is doubled, and the command gets every word unchanged.
 */
export function unitCommand(words: readonly string[]): string[] {
  return words.map((word) => word.replaceAll("$", "$$$$"));
}

/** The slice that holds every Engineer and detached job; the runner caps it. */
export const WORK_SLICE = "devd-work.slice";

/** The cap of `WORK_SLICE`, as a share of physical memory. */
export const WORK_SLICE_MAX = "60%";

/**
 * The `systemd-run` arguments that limit a unit's memory, or none off Linux and for roles with
 * no row. Values are percentages of physical memory, so no `MemTotal` is read at launch.
 * Engineers and detached jobs share `WORK_SLICE`, may not use swap and are the kernel's first
 * choice for a kill. The EM and a TL have a lower cap and keep the inherited OOM score.
 */
export function memoryArgs(role: SessionTarget["role"] | "job", platform: string): string[] {
  if (platform !== "linux") return [];
  if (role === "engineer" || role === "job")
    return [
      `--slice=${WORK_SLICE}`,
      "--property=MemoryHigh=40%",
      "--property=MemoryMax=50%",
      "--property=MemorySwapMax=0",
      "--property=OOMPolicy=stop",
      "--property=OOMScoreAdjust=500",
    ];
  if (role === "em" || role === "operator" || role === "tl")
    return ["--property=MemoryHigh=8%", "--property=MemoryMax=10%", "--property=OOMPolicy=stop"];
  return [];
}

/** A test session's run-time limit, in seconds: systemd stops its unit after an hour. */
const TEST_SESSION_MAX_SECONDS = 3600;

/** The request that starts a session: run() takes it as it is. */
export type LaunchPlan = {
  readonly cmd: string;
  readonly args: string[];
  /** systemd-run's environment; each variable is passed on to the unit by name. */
  readonly env: Record<string, string>;
  /** The systemd user unit the session runs in. */
  readonly unit: string;
  /**
   * Set when the session has a secret: the runner writes `content` to `path` (mode 0600)
   * before it runs the plan. The unit reads the file and removes it, so the secret is in the
   * session's process env only, never in the unit's env or on a command line.
   */
  readonly secretFile?: { readonly path: string; readonly content: string };
  /** Set when the spec has `secretEnv`: the same file rules as `secretFile`. */
  readonly varsFile?: { readonly path: string; readonly content: string };
  /**
   * Set when the launch took a `messagePath`: the runner writes `content` (the first
   * message) to `path` (mode 0600) before it runs the plan. The unit reads and removes it.
   */
  readonly messageFile?: { readonly path: string; readonly content: string };
  /** Set when the launch took an `instructions` word: the same file rules as `messageFile`. */
  readonly instructionsFile?: { readonly path: string; readonly content: string };
};

/** The systemd user unit a session runs in. */
export function unitName(sessionId: string): string {
  return `devd-session-${sessionId}`;
}

/** The tmux socket and session a session runs in. */
export function tmuxName(sessionId: string): string {
  return `devd-${sessionId}`;
}

/**
 * The words that run `command`. The first message and the role (the word of `command` at
 * `instructions.index`) are read from their files when the unit starts.
 */
function commandWords(
  command: readonly string[],
  messagePath: string | undefined,
  instructions: { readonly path: string; readonly index: number } | undefined,
): string[] {
  if (instructions === undefined)
    return messagePath === undefined ? [...command] : messageLoader(messagePath, command);
  return fileWordLoader(
    [
      { path: instructions.path, index: instructions.index },
      ...(messagePath === undefined ? [] : [{ path: messagePath, index: command.length }]),
    ],
    [...command, ...(messagePath === undefined ? [] : [""])],
  );
}

/** How long the cleanup leaves a session folder whose card is still open: 30 days. */
const SESSION_TEMP_MAX_AGE_S = 30 * 24 * 3600;

/**
 * Gives a session of a card its own temp folder and sets `TMPDIR` to it. The folder is made by
 * `devdTemp` with the card as owner, so the cleanup removes it when the card is done. Each start
 * and each resume calls this, so the folder exists before the first command. A session with no
 * card keeps the `TMPDIR` it has, and so does one whose folder cannot be made. Returns the folder, or undefined when there is none.
 */
export function sessionTempFolder(
  spec: SessionSpec,
  env: Record<string, string>,
): string | undefined {
  if (spec.target.role !== "engineer") return undefined;
  try {
    const dir = devdTemp("session", spec.target.card, { env, maxAgeS: SESSION_TEMP_MAX_AGE_S });
    env.TMPDIR = dir;
    return dir;
  } catch {
    // A home that cannot be written must not stop the session: it then starts as it did before.
    return undefined;
  }
}

/** The tmux command of a session, with the loaders of its secret, role and first message. */
function tmuxWords(
  spec: SessionSpec,
  command: readonly string[],
  env: Record<string, string>,
  opts: {
    readonly tmux: string;
    readonly platform: string;
    readonly secretFile: { readonly path: string } | undefined;
    readonly varsFile: { readonly path: string } | undefined;
    readonly messagePath: string | undefined;
    readonly instructions: { readonly path: string; readonly index: number } | undefined;
    readonly register: { readonly members: string; readonly attempt?: string } | undefined;
    readonly unsetVariables: readonly string[] | undefined;
  },
): string[] {
  const { tmux, platform, secretFile, varsFile, register, instructions } = opts;
  return [
    "tmux",
    "-L",
    tmux,
    "new-session",
    "-d",
    "-s",
    tmux,
    "-c",
    spec.cwd,
    "--",
    ...(secretFile === undefined ? [] : secretLoader(secretFile.path)),
    ...(spec.target.role === "engineer" ? engineerEnvLoader() : []),
    ...(platform === "darwin" && register !== undefined
      ? [
          "sh",
          "-c",
          registerScript([], register.attempt !== undefined, ""),
          "devd-register",
          register.members,
          ...(register.attempt === undefined ? [] : [register.attempt]),
        ]
      : []),
    "env",
    ...CREDENTIAL_VARIABLES.flatMap((name) => ["-u", name]),
    ...HOST_SERVER_VARIABLES.flatMap((name) => ["-u", name]),
    ...[...VERIFIER_STAGING_VARIABLES, CODEX_ENGINEER_VARIABLE, CODEX_VERIFIER_VARIABLE]
      .filter((name) => !Object.hasOwn(env, name))
      .flatMap((name) => ["-u", name]),
    ...(opts.unsetVariables ?? []).flatMap((name) => ["-u", name]),
    ...(varsFile === undefined ? [] : varsLoader(varsFile.path)),
    ...commandWords(command, opts.messagePath, instructions),
  ];
}

/** Runs an interactive agent under the same Linux user unit and terminal. */
export function linuxInteractiveLaunch(
  spec: SessionSpec,
  command: readonly string[],
  env: Record<string, string>,
  opts: {
    readonly sessionId: string;
    readonly secretPath?: string;
    readonly messagePath?: string;
    /** The word of `command` at `index` is empty; the unit fills it with `content` from `path`. */
    readonly instructions?: {
      readonly path: string;
      readonly index: number;
      readonly content: string;
    };
    readonly platform?: string;
    readonly unsetVariables?: readonly string[];
    /** On macOS: the session writes its own `pid lstart` line to `members` (and `attempt`) first. */
    readonly register?: { readonly members: string; readonly attempt?: string };
  },
): LaunchPlan {
  const { sessionId } = opts;
  const secretFile =
    spec.secret === undefined || opts.secretPath === undefined
      ? undefined
      : { path: opts.secretPath, content: spec.secret };
  const varsFile = varsFileOf(spec, opts.secretPath);
  const messageFile =
    opts.messagePath === undefined
      ? undefined
      : { path: opts.messagePath, content: spec.firstMessage };
  const { instructions } = opts;
  const instructionsFile =
    instructions === undefined
      ? undefined
      : { path: instructions.path, content: instructions.content };
  const platform = opts.platform ?? process.platform;
  const unit = unitName(sessionId);
  const tmux = tmuxName(sessionId);
  const words = tmuxWords(spec, command, env, {
    tmux,
    platform,
    secretFile,
    varsFile,
    messagePath: messageFile?.path,
    instructions,
    register: opts.register,
    unsetVariables: opts.unsetVariables,
  });
  const files = {
    ...(secretFile === undefined ? {} : { secretFile }),
    ...(varsFile === undefined ? {} : { varsFile }),
    ...(messageFile === undefined ? {} : { messageFile }),
    ...(instructionsFile === undefined ? {} : { instructionsFile }),
  };
  // On macOS the tmux server is the session's own; no systemd unit holds it.
  const [launcher = "", ...rest] = words;
  if (platform === "darwin") return { cmd: launcher, args: rest, env, unit, ...files };
  return {
    cmd: "systemd-run",
    args: systemdArgs(spec, env, unit, platform, words),
    env,
    unit,
    ...files,
  };
}

/** The `systemd-run` arguments that run `words` in a user unit. */
function systemdArgs(
  spec: SessionSpec,
  env: Record<string, string>,
  unit: string,
  platform: string,
  words: readonly string[],
): string[] {
  return [
    "--user",
    "--unit",
    unit,
    "--description",
    `devd session ${sessionName(spec.target)}`,
    "--collect",
    "--quiet",
    "--property=Type=forking",
    ...memoryArgs(spec.target.role, platform),
    ...(platform === "linux" && spec.testSession === true
      ? [`--property=RuntimeMaxSec=${TEST_SESSION_MAX_SECONDS}`]
      : []),
    "--working-directory",
    spec.cwd,
    ...Object.keys(env).flatMap((name) => ["--setenv", name]),
    "--",
    ...unitCommand(words),
  ];
}
