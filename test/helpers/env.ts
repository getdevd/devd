/**
 * The environment of every real child a test starts. This is the only test file that
 * reads the machine's PATH (the test-hygiene lint enforces it).
 *
 * The tools tests run are resolved once per run, from the PATH `bun test` started
 * with, and a required tool that is missing fails the run at once with its name. The
 * child PATH holds only the directories those tools were found in (in their original
 * order, so each name resolves to the same file) and Bun's own directory: a shim or
 * wrapper elsewhere on the machine's PATH is never reached. Git reads no global or
 * system config and makes SHA-1 repositories, so fixture object ids keep their
 * length. Locale and colour are fixed, so reporter text does not change with the
 * machine. TMPDIR and DEVD_TEST_RUN pass through, so every child of the gate is found
 * by its marker and writes its temp files under the run root.
 */

import { appendFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { bareIdCompat } from "../../src/core/card-namespaces.ts";
import { systemClock } from "../../src/core/clock.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import type { TransportDeps } from "../../src/remote/transport.ts";

/** Tools some test runs directly, or that a script under test runs. */
const REQUIRED = [
  "git",
  "sh",
  "bash",
  "env",
  "cat",
  "head",
  "tr",
  "ps",
  "sleep",
  "true",
  "touch",
  "mkdir",
  "rm",
  "cp",
  "mv",
  "ln",
  "chmod",
  "mktemp",
  "dirname",
  "basename",
  "uname",
  "grep",
  "awk",
  "sed",
  "sort",
  "find",
  "kill",
  "perl",
  "od",
  "wc",
  "cut",
  "id",
  "tar",
  "gzip",
];

/** Tools a test needs only on some systems or for one check; absent ones are left out. */
const OPTIONAL = ["node", "shellcheck", "gitleaks", "sha256sum", "shasum", "curl", "tmux", "flock"];

const machinePath = process.env.PATH ?? "/usr/bin:/bin";

function resolveTools(): Map<string, string> {
  const found = new Map<string, string>();
  const missing: string[] = [];
  for (const name of [...REQUIRED, ...OPTIONAL]) {
    const path = Bun.which(name, { PATH: machinePath });
    if (path !== null) found.set(name, path);
    else if (REQUIRED.includes(name)) missing.push(name);
  }
  if (missing.length > 0) {
    throw new Error(`the tests need these tools on PATH: ${missing.join(", ")}`);
  }
  return found;
}

/** Each tool's resolved path, by name. */
const TOOLS: ReadonlyMap<string, string> = resolveTools();

/**
 * On macOS /usr/bin/git is a shim that runs xcrun to find the developer tools' git on
 * every call, and a test file can start hundreds of git processes. The children get
 * that git's own directory first instead, when it is installed where xcrun looks.
 */
function directGitDir(): string[] {
  if (process.platform !== "darwin" || TOOLS.get("git") !== "/usr/bin/git") return [];
  const developer = process.env.DEVELOPER_DIR;
  const candidates = [
    ...(developer === undefined ? [] : [join(developer, "usr/bin/git")]),
    "/Library/Developer/CommandLineTools/usr/bin/git",
    "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
  ];
  const git = candidates.find((p) => existsSync(p));
  return git === undefined ? [] : [dirname(git)];
}

/**
 * The directories holding the resolved tools, in the machine PATH's order, then Bun's;
 * on macOS the developer tools' git directory comes first.
 */
const TOOL_PATH = (() => {
  const dirs = new Set([...TOOLS.values()].map((p) => dirname(p)));
  const ordered = machinePath.split(":").filter((d) => dirs.has(d));
  return [...new Set([...directGitDir(), ...ordered, dirname(process.execPath)])].join(":");
})();

/**
 * Bun's download cache (compile targets for another OS, packages): the machine's own,
 * so a child with a fresh HOME does not download a compile target again on every run.
 */
const BUN_CACHE =
  process.env.BUN_INSTALL_CACHE_DIR ??
  join(process.env.HOME ?? "/nonexistent", ".bun/install/cache");

/** The resolved path of a tool, or an error naming it. */
export function tool(name: string): string {
  const path = TOOLS.get(name);
  if (path === undefined) throw new Error(`${name} is not installed (not found on PATH)`);
  return path;
}

/**
 * The global git config of every child: only `gc.autoDetach` and `maintenance.autoDetach` off, so
 * a `git gc --auto` that a test's git starts ends before git returns and not after the test.
 */
const GIT_CONFIG_FILE = join(import.meta.dir, "gitconfig");

/** Fixed for every child: no user git config, SHA-1 repos, C locale, no colour. */
const FIXED = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: GIT_CONFIG_FILE,
  GIT_DEFAULT_HASH: "sha1",
  GIT_TERMINAL_PROMPT: "0",
  LANG: "C",
  LC_ALL: "C",
  NO_COLOR: "1",
  TERM: "dumb",
  BUN_INSTALL_CACHE_DIR: BUN_CACHE,
  // tsc turns on Node's compile cache, which writes into TMPDIR, the gate's run root.
  NODE_DISABLE_COMPILE_CACHE: "1",
};

/**
 * What a child inherits from the harness: the run root as TMPDIR and the run marker.
 * A test that builds a minimal env by hand (no controlled PATH) still starts with this.
 */
function passed(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ["TMPDIR", "DEVD_TEST_RUN"]) {
    const value = process.env[name];
    if (value !== undefined) out[name] = value;
  }
  // A child process follows the bare-id compat path of this test process.
  if (bareIdCompat()) out.DEVD_BARE_ID_COMPAT = "1";
  return out;
}

/**
 * A child's whole environment: the controlled PATH, `home` as HOME, DEVD_CLEANUP_TMPROOT
 * under `home` (so disk-cleanup.sh never reads the machine's /tmp), and `extra` last
 * (a test's own PATH there replaces the controlled one; build it with `withPath`).
 */
export function childEnv(
  home: string,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  // The clean-up script falls back to the machine's /tmp without this; a test's own value wins.
  const cleanupTmp = { DEVD_CLEANUP_TMPROOT: join(home, "cleanup-tmproot") };
  // The tests of its docker, tmp and conversation rules run as on a fleet machine; a test of the
  // personal machine sets the scope to "" itself.
  const cleanupScope = { DEVD_CLEANUP_SCOPE: "machine" };
  // A gate run sweeps the folders in /dev/shm that no process holds. A test's own gate run must
  // not reach the real one, whose run folder it would remove; a test of the sweep sets its own.
  const shm = { DEVD_TEST_RUN_SHM: join(home, "no-shm") };
  return {
    ...FIXED,
    ...passed(),
    ...cleanupTmp,
    ...cleanupScope,
    ...shm,
    PATH: TOOL_PATH,
    HOME: home,
    ...extra,
  };
}

/** The wall-clock second now, for matching a child's recorded start. */
export function wallSeconds(): number {
  return Math.floor(systemClock.now() / 1000);
}

/**
 * Records a started child for the test gate (scripts/test-run.sh): its pid, which is
 * also its session and process group id (run() starts every child detached), and the
 * wall-clock second it started. After each bun process the gate kills whatever is
 * still running in a recorded group, even a grandchild whose environment lost the run
 * marker, but only once the group's leader, if alive, is the process that started
 * then: a pid the system gave to another process is never signalled. Outside the
 * gate, nothing.
 */
export function recordChild(pid: number): void {
  const file = process.env.DEVD_TEST_RUN_PIDS;
  const startedS = wallSeconds();
  if (file !== undefined && file !== "") appendFileSync(file, `${pid} ${startedS}\n`);
}

/** The controlled PATH with `dirs` (such as a stub directory) in front. */
export function withPath(...dirs: readonly string[]): string {
  return [...dirs, TOOL_PATH].join(":");
}

/** Transport deps for real children: the real clock enforces each timeout. */
export function realDeps(env: Record<string, string>): TransportDeps {
  return { clock: systemClock, logger: new MemoryLogger(systemClock), env };
}
