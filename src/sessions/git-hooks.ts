import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Config, devdHome, engineerWritablePaths, standaloneInstall } from "../core/config.ts";
import { GIT_HOOKS_FROM_VARIABLE } from "../core/run.ts";
import { CREDENTIAL_VARIABLES } from "./runner.ts";
import { runSandboxPolicy } from "./sandbox-policy.ts";

/** The client hooks of git: each gets one entry in the hooks folder of devd. */
const CLIENT_HOOKS: readonly string[] = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-auto-gc",
  "post-rewrite",
  "post-index-change",
  "reference-transaction",
  "push-to-checkout",
  "fsmonitor-watchman",
  "sendemail-validate",
];

/** What the hooks folder is built from. */
type GitHookInputs = {
  /** The folder of the entries. */
  readonly folder: string;
  /** The folder of the temp folders of hook runs; the hourly cleanup reclaims them by their marker. */
  readonly tmpRoot: string;
  /** The `srt` command; null when it is not on the PATH. */
  readonly srt: string | null;
  /** The project's `engineer_writable` paths. */
  readonly extraWritable?: readonly string[] | undefined;
  /** The `sessions.engineer.allowed_hosts` entries. */
  readonly allowedHosts?: readonly string[] | undefined;
  /** The user's home, for the cache folders. */
  readonly home?: string | undefined;
};

/** `value` in single quotes, for a shell. */
function quoted(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The `srt` settings of a hook, with the four paths that only the hook's run knows as
 * placeholders. The git data is denied for writing, also when it is inside the checkout.
 */
function settingsTemplate(inputs: GitHookInputs): string {
  const policy = runSandboxPolicy({
    checkout: "@CHECKOUT@",
    tmp: "@TMP@",
    extraWritable: inputs.extraWritable,
    allowedHosts: inputs.allowedHosts,
    home: inputs.home,
  });
  return JSON.stringify({
    filesystem: {
      allowWrite: policy.allowWrite,
      denyRead: [],
      denyWrite: ["@GITDIR@", "@COMMONDIR@"],
    },
    network: { strictAllowlist: true, allowedDomains: policy.allowedDomains, deniedDomains: [] },
  });
}

/**
 * The entry of one hook, a `sh` script. It removes what devd added to the git environment
 * and the credential variables, finds the hook that git would have started without devd,
 * and runs it through `srt` with the same arguments and input. No hook: exit 0. A hook
 * and no `srt`: exit 1; the hook never runs outside the sandbox.
 */
function entryScript(name: string, inputs: GitHookInputs): string {
  const unsetCredentials = CREDENTIAL_VARIABLES.join(" ");
  return `#!/bin/sh
# devd git hook entry: ${name}
FROM=\${${GIT_HOOKS_FROM_VARIABLE}-}
case $FROM in
  '' | *[!0-9]*) ;;
  *)
    NEXT=$((FROM + 1))
    eval "unset GIT_CONFIG_KEY_$FROM GIT_CONFIG_VALUE_$FROM GIT_CONFIG_KEY_$NEXT GIT_CONFIG_VALUE_$NEXT"
    if [ "$FROM" -gt 0 ]; then
      GIT_CONFIG_COUNT=$FROM
      export GIT_CONFIG_COUNT
    else
      unset GIT_CONFIG_COUNT
    fi
    ;;
esac
unset ${GIT_HOOKS_FROM_VARIABLE} ${unsetCredentials}
HOOK=$(git rev-parse --path-format=absolute --git-path hooks/${name} 2>/dev/null) || exit 0
[ -f "$HOOK" ] && [ -x "$HOOK" ] || exit 0
SRT=${quoted(inputs.srt ?? "")}
[ -n "$SRT" ] || SRT=$(command -v srt)
if [ -z "$SRT" ]; then
  echo "devd: the ${name} hook of this repo needs srt, and srt is not on the PATH; the hook did not run" >&2
  exit 1
fi
DIR=${quoted(inputs.folder)}
TMPROOT=${quoted(inputs.tmpRoot)}
CHECKOUT=$(git rev-parse --show-toplevel 2>/dev/null) || CHECKOUT=$(pwd)
GITDIR=$(git rev-parse --absolute-git-dir 2>/dev/null) || GITDIR=$CHECKOUT/.git
COMMONDIR=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || COMMONDIR=$GITDIR
mkdir -p "$TMPROOT" || exit 1
TMP=$(mktemp -d "$TMPROOT/t-XXXXXX") || exit 1
NOW=$(date +%s)
printf 'owner=git-hook\ncreated=%s\ncreated_ms=%s000\nmax_age_s=3600\nmin_age_s=0\n' "$NOW" "$NOW" >"$TMP/.devd-temp"
FILE=$(mktemp "$DIR/settings/s.XXXXXX") || exit 1
fill() {
  printf '%s' "$1" | sed -e 's/\\\\/\\\\\\\\/g' -e 's/"/\\\\"/g' -e 's/[\\&|]/\\&/g'
}
printf '%s' ${quoted(settingsTemplate(inputs))} |
  sed -e "s|@CHECKOUT@|$(fill "$CHECKOUT")|g" -e "s|@TMP@|$(fill "$TMP")|g" \\
    -e "s|@GITDIR@|$(fill "$GITDIR")|g" -e "s|@COMMONDIR@|$(fill "$COMMONDIR")|g" >"$FILE"
CLAUDE_CODE_TMPDIR=$TMP
export CLAUDE_CODE_TMPDIR
"$SRT" --settings "$FILE" -- "$HOOK" "$@"
CODE=$?
rm -f "$FILE"
exit $CODE
`;
}

/** Writes `path` whole, so a command that starts at the same time never reads half of it. */
function writeAtomic(path: string, text: string): void {
  const part = `${path}.${process.pid}.part`;
  writeFileSync(part, text, { mode: 0o755 });
  renameSync(part, path);
}

/** Writes the hooks folder: one entry for each client hook, and the folders the entries use. */
function writeGitHooks(inputs: GitHookInputs): void {
  mkdirSync(join(inputs.folder, "settings"), { recursive: true, mode: 0o700 });
  for (const name of CLIENT_HOOKS)
    writeAtomic(join(inputs.folder, name), entryScript(name, inputs));
}

/**
 * The hooks folder of a command, written when it is needed; null when git runs the hooks
 * as before. It is needed on macOS with a standalone install.
 */
export function gitHooksFolderOf(opts: {
  readonly config: Config;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: string;
}): string | null {
  const { config, env } = opts;
  if (opts.platform !== "darwin" || !standaloneInstall(config)) return null;
  const folder = join(devdHome(env), "git-hooks");
  const project = env.DEVD_PROJECT;
  writeGitHooks({
    folder,
    tmpRoot: join(devdHome(env), "tmp", "git-hook", "hook"),
    srt: Bun.which("srt", { PATH: env.PATH ?? "" }),
    extraWritable: engineerWritablePaths(config, "engineer", project || undefined),
    allowedHosts: config.sessions?.engineer?.allowed_hosts ?? [],
    home: env.HOME,
  });
  return folder;
}
