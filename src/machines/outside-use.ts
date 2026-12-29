import { err, ok, type Result } from "../core/result.ts";
import type { Transport } from "../remote/transport.ts";

/** The default for `sweep.load_limit`: the 1-minute load at which a machine counts as in use. */
export const DEFAULT_LOAD_LIMIT = 2.0;

/** Seconds a build process must have run before it counts as a long-running build. */
const LONG_BUILD_SECONDS = 300;

/** Seconds the read may take before it counts as failed. */
const READ_TIMEOUT_MS = 20_000;

const AGENTS = new Set(["claude", "codex"]);
const BUILDS = new Set([
  "make",
  "cmake",
  "ninja",
  "cargo",
  "rustc",
  "gcc",
  "g++",
  "cc1",
  "cc1plus",
  "go",
  "gradle",
  "mvn",
  "tsc",
  "webpack",
  "build",
]);

/** What one read of a machine found. */
export type OutsideReading = {
  readonly load1: number;
  readonly tmux_sessions: number;
  readonly users: string[];
  readonly agents: string[];
  readonly builds: string[];
};

/** Reads a machine over ssh. An error is the reason the read failed. */
export type OutsideReader = (alias: string) => Promise<Result<OutsideReading, string>>;

/**
 * The shell script the read runs; it prints one tagged line per fact and exits non-zero when
 * any part cannot be read, so a failed `who` or `ps` is never taken for a clean machine. A
 * tmux with no server, or no tmux, has no sessions.
 */
const SCRIPT = `
l=$(cut -d' ' -f1 /proc/loadavg) || exit 11
echo "LOAD $l"
if command -v tmux >/dev/null 2>&1; then
  t=$(tmux ls 2>&1); rc=$?
  if [ $rc -eq 0 ]; then n=$(printf '%s\\n' "$t" | wc -l)
  elif printf '%s' "$t" | grep -Eq 'no server running|No such file or directory'; then n=0
  else exit 12; fi
else n=0; fi
echo "TMUX $n"
w=$(who) || exit 13
printf '%s\\n' "$w" | awk 'NF {print "USER " $1}'
p=$(ps -eo etimes=,args=) || exit 14
printf '%s\\n' "$p" | awk 'NF {print "PROC " $0}'
`;

/** Programs that run another program named by their first argument. */
const INTERPRETERS = new Set(["node", "bun", "python", "sh", "bash"]);

/** Package runners; with a build or test word in their arguments they are a build. */
const RUNNERS = new Set(["npm", "pnpm", "yarn", "bun", "npx"]);
const RUNNER_WORDS = new Set(["build", "test", "install", "ci"]);

const base = (word: string | undefined): string => (word ?? "").split("/").pop() ?? "";

/**
 * Per interpreter: the options that take the next word as their value, and the options after
 * which the next word is the module or command to run. The `--name=value` form needs no
 * entry, as it is one word. An interpreter that is not listed has no value options.
 */
const INTERPRETER_OPTIONS: Record<string, { values: string[]; runs: string[] }> = {
  node: {
    values: [
      "-C",
      "-r",
      "--allow-fs-read",
      "--allow-fs-write",
      "--build-snapshot-config",
      "--conditions",
      "--cpu-prof-dir",
      "--cpu-prof-interval",
      "--cpu-prof-name",
      "--diagnostic-dir",
      "--disable-proto",
      "--disable-warning",
      "--dns-result-order",
      "--env-file",
      "--env-file-if-exists",
      "--experimental-config-file",
      "--experimental-loader",
      "--experimental-package-map",
      "--experimental-sea-config",
      "--experimental-test-isolation",
      "--experimental-test-tag-filter",
      "--heap-prof-dir",
      "--heap-prof-interval",
      "--heap-prof-name",
      "--heapsnapshot-near-heap-limit",
      "--heapsnapshot-signal",
      "--icu-data-dir",
      "--import",
      "--input-type",
      "--loader",
      "--localstorage-file",
      "--max-http-header-size",
      "--max-old-space-size",
      "--max-old-space-size-percentage",
      "--network-family-autoselection-attempt-timeout",
      "--openssl-config",
      "--redirect-warnings",
      "--report-dir",
      "--report-directory",
      "--report-filename",
      "--report-signal",
      "--require",
      "--secure-heap",
      "--secure-heap-min",
      "--snapshot-blob",
      "--stack-size",
      "--test-concurrency",
      "--test-name-pattern",
      "--test-reporter",
      "--test-reporter-destination",
      "--test-shard",
      "--test-skip-pattern",
      "--test-timeout",
      "--title",
      "--tls-cipher-list",
      "--tls-keylog",
      "--trace-event-categories",
      "--trace-event-file-pattern",
      "--unhandled-rejections",
      "--use-largepages",
      "--v8-pool-size",
      "--watch-kill-signal",
      "--watch-path",
    ],
    runs: ["-e", "--eval", "-p", "--print", "--run"],
  },
  bun: {
    values: [
      "--conditions",
      "--config",
      "--console-depth",
      "--cpu-prof-dir",
      "--cpu-prof-interval",
      "--cpu-prof-name",
      "--cron-period",
      "--cron-title",
      "--cwd",
      "--define",
      "--disable-warning",
      "--dns-result-order",
      "--drop",
      "--elide-lines",
      "--env-file",
      "--extension-order",
      "--feature",
      "--fetch-preconnect",
      "--filter",
      "--heap-prof-dir",
      "--heap-prof-interval",
      "--heap-prof-name",
      "--import",
      "--install",
      "--jsx-factory",
      "--jsx-fragment",
      "--jsx-import-source",
      "--jsx-runtime",
      "--loader",
      "--main-fields",
      "--max-http-header-size",
      "--port",
      "--preload",
      "--redirect-warnings",
      "--require",
      "--shell",
      "--title",
      "--tsconfig-override",
      "--unhandled-rejections",
      "--user-agent",
      "--watch-kill-signal",
      "-F",
      "-c",
      "-d",
      "-l",
      "-r",
    ],
    runs: ["-e", "--eval", "-p", "--print"],
  },
  python: { values: ["-W", "-X", "-Q", "--check-hash-based-pycs"], runs: ["-m", "-c"] },
  sh: { values: ["-o", "+o", "-O", "+O", "--rcfile", "--init-file"], runs: ["-c"] },
};

/** The table row of an interpreter by its program name, such as `python3.12` or `bash`. */
function optionsOf(name: string): { values: string[]; runs: string[] } {
  const key = name.replace(/[0-9.]+$/, "").replace(/^(bash|dash|zsh)$/, "sh");
  return INTERPRETER_OPTIONS[key] ?? { values: [], runs: [] };
}

/** The script an interpreter runs: its first word that is not an option or an option value. */
function scriptOf(argv: string[]): string | undefined {
  const { values, runs } = optionsOf(base(argv[0]));
  for (let i = 1; i < argv.length; i++) {
    const w = argv[i] ?? "";
    if (runs.includes(w)) return argv[i + 1];
    if (values.includes(w)) i++;
    else if (!w.startsWith("-")) return w;
  }
  return undefined;
}

/** What a process is, from its elapsed seconds and its command line. */
function procKind(etimes: string | undefined, argv: string[]): "agent" | "build" | null {
  const first = base(argv[0]);
  const names = INTERPRETERS.has(first.replace(/[0-9.]+$/, ""))
    ? [first, base(scriptOf(argv))]
    : [first];
  if (names.some((n) => AGENTS.has(n))) return "agent";
  if (Number(etimes) < LONG_BUILD_SECONDS) return null;
  if (names.some((n) => BUILDS.has(n))) return "build";
  if (RUNNERS.has(first) && argv.slice(1).some((w) => RUNNER_WORDS.has(w))) return "build";
  return null;
}

/** The lines of the script's output with the given tag, as their fields after the tag. */
function tagged(text: string, tag: string): string[][] {
  return text
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((f) => f[0] === tag)
    .map((f) => f.slice(1));
}

/** Parses the script's output; an error when the load or tmux line is missing or not a number. */
export function parseReading(text: string): Result<OutsideReading, string> {
  const load1 = Number(tagged(text, "LOAD")[0]?.[0] ?? Number.NaN);
  const tmux = Number(tagged(text, "TMUX")[0]?.[0] ?? Number.NaN);
  if (!Number.isFinite(load1) || !Number.isFinite(tmux))
    return err("the read gave no load average or tmux count");
  const procs = tagged(text, "PROC").map(([etimes, ...argv]) => ({
    comm: base(argv[0]),
    kind: procKind(etimes, argv),
  }));
  const named = (kind: "agent" | "build") =>
    procs.filter((p) => p.kind === kind).map((p) => p.comm);
  const users = new Set(tagged(text, "USER").map((f) => f[0] ?? ""));
  return ok({
    load1,
    tmux_sessions: tmux,
    users: [...users],
    agents: named("agent"),
    builds: named("build"),
  });
}

/** The reader that runs the script on the machine through `transport`. */
export function sshReader(transport: Pick<Transport, "exec">): OutsideReader {
  return async (alias) => {
    let res: Awaited<ReturnType<Transport["exec"]>>;
    try {
      res = await transport.exec(alias, ["sh", "-c", SCRIPT], { timeoutMs: READ_TIMEOUT_MS });
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e));
    }
    if (!res.ok) return err(`ssh read failed: ${res.error.kind}`);
    if (res.value.exitCode !== 0) return err(`ssh read exited ${res.value.exitCode}`);
    return parseReading(res.value.stdout);
  };
}

/** The signs of use outside devd in a reading; empty for a clean machine. */
export function signsOfUse(r: OutsideReading, loadLimit: number): string[] {
  const signs: string[] = [];
  if (r.load1 > loadLimit) signs.push(`load ${r.load1} above ${loadLimit}`);
  if (r.tmux_sessions > 0) signs.push(`${r.tmux_sessions} tmux session(s)`);
  if (r.users.length > 0) signs.push(`logged-in user(s) ${r.users.join(", ")}`);
  if (r.agents.length > 0) signs.push(`agent process(es) ${r.agents.join(", ")}`);
  if (r.builds.length > 0) signs.push(`long-running build process(es) ${r.builds.join(", ")}`);
  return signs;
}
