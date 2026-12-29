/**
 * The macOS form of the poll timer: two launchd agents, the pair that Linux has as two systemd
 * timers. This is the only place devd names launchctl. It builds the plists and the requests.
 */
import type { SystemctlRequest, SystemctlRunner } from "./systemctl.ts";

export const POLL_LABEL = "devd.poll";
export const CHECK_LABEL = "devd.tick-check";

/**
 * A plist holds no value of the poll env file. The program reads the file at each run and
 * exports each `NAME=value` line with `export`, never as shell code, so `$(...)` stays text.
 * A value in single or double quotes loses them; a line that is no `NAME=value` is left out.
 * `$1` is the file, `$2` is the time limit in seconds, the rest is the command. The limit is read
 * after the file is loaded, so a name in the file, such as `limit`, cannot change it.
 * macOS has no `timeout` command, so the shell is the limit: it starts the command as its child.
 * After the limit it sends TERM, and KILL after KILL_GRACE_S more seconds when the child still
 * runs. It exits with the exit code of the child. A TERM to the shell goes on to the child. When the
 * child ends, the timer of the shell ends with it, so no `sleep` stays behind.
 */
const KILL_GRACE_S = 10;
const LOADER = `f=$1
if [ -f "$f" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line=\${line%$(printf '\\r')}
    case $line in [A-Za-z_]*=*) ;; *) continue ;; esac
    name=\${line%%=*}
    case $name in *[!A-Za-z0-9_]*) continue ;; esac
    value=\${line#*=}
    case $value in
      \\"*\\") value=\${value#\\"}; value=\${value%\\"} ;;
      \\'*\\') value=\${value#\\'}; value=\${value%\\'} ;;
    esac
    export "$name=$value"
  done < "$f"
fi
limit=$2; shift 2
"$@" &
pid=$!
trap 'kill -TERM "$pid" 2>/dev/null' TERM INT HUP
(
  trap 'kill "$sp" 2>/dev/null; exit 0' TERM
  sleep "$limit" & sp=$!
  wait "$sp" || exit 0
  kill -TERM "$pid" 2>/dev/null
  sleep ${KILL_GRACE_S} & sp=$!
  wait "$sp" || exit 0
  kill -KILL "$pid" 2>/dev/null
) &
timer=$!
while :; do
  wait "$pid"; code=$?
  kill -0 "$pid" 2>/dev/null || break
done
kill -TERM "$timer" 2>/dev/null
wait "$timer" 2>/dev/null
exit "$code"
`;

const xml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const str = (text: string): string => `<string>${xml(text)}</string>`;

export type AgentSpec = {
  readonly label: string;
  /** The devd arguments after the path, such as `poll` or `poll --check-tick`. */
  readonly args: readonly string[];
  readonly intervalSeconds: number;
  readonly env: Readonly<Record<string, string>>;
};

/** The plist of one agent: it runs at load and at each interval, as a fresh process. */
export function plistFor(
  spec: AgentSpec,
  devd: string,
  pollEnvFile: string,
  limitSeconds: number,
): string {
  const argv = [
    "/bin/sh",
    "-c",
    LOADER,
    "devd-agent",
    pollEnvFile,
    String(limitSeconds),
    devd,
    ...spec.args,
  ];
  const env = Object.entries(spec.env)
    .map(([name, value]) => `    <key>${xml(name)}</key>\n    ${str(value)}\n`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${str(spec.label)}
  <key>ProgramArguments</key>
  <array>
${argv.map((a) => `    ${str(a)}\n`).join("")}  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}  </dict>
  <key>StartInterval</key>
  <integer>${spec.intervalSeconds}</integer>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`;
}

const domain = (uid: number): string => `gui/${uid}`;

/** `launchctl bootout gui/<uid>/<label>`; an agent that is not loaded makes it fail, which is fine. */
export function bootout(
  runner: SystemctlRunner,
  uid: number,
  label: string,
): Promise<string | null> {
  return runner(request(["bootout", `${domain(uid)}/${label}`]));
}

export function bootstrap(
  runner: SystemctlRunner,
  uid: number,
  plistPath: string,
): Promise<string | null> {
  return runner(request(["bootstrap", domain(uid), plistPath]));
}

const request = (args: string[]): SystemctlRequest => ({ cmd: "launchctl", args });
