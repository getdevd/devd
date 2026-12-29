/**
 * The fake test tree of scripts/test-run.sh and the helpers that run the gate on it,
 * shared by the test-run-part*.test.ts files. Each case copies the script and
 * lint/test-tiers.ts into its own root, writes test files whose text is a shell script,
 * and points DEVD_TEST_RUN_BUN at a fake bun that runs each test file it is given with sh.
 */
import { test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { MemoryLogger } from "../../src/core/log.ts";
import { run } from "../../src/core/run.ts";
import { exec, execHeld } from "./cli.ts";
import { childEnv, recordChild } from "./env.ts";
import { fileJobsFor } from "./file-jobs.ts";
import { REPO_ROOT } from "./paths.ts";
import { pollUntil } from "./race.ts";
import { SupervisedClock } from "./supervised-clock.ts";
import { lastingTempDir } from "./tmp.ts";

/** One gate run on a fake tree: the gate's own steps, at most one deadline, the sweep. */
export const GATE_MS = 30_000;
/** One test: its setup child, two sequential gate runs and cleanup. */
export const TEST_MS = 2 * GATE_MS + 15_000;

/** A fake `bun test`: records its arguments, then runs each file it is given with sh. */
const FAKE_BUN = `#!/bin/sh
# The gate asks for the version once, to key its binary cache; that call is not a test run.
if [ "$1" = --version ]; then echo fake-1; exit 0; fi
if [ "$1" = build ]; then
  # The gate's one build: log it with a time stamp, then write the --outfile.
  while [ $# -gt 0 ]; do [ "$1" = --outfile ] && out="$2"; shift; done
  [ -z "$FAKE_BUILD_LOG" ] || echo "build-start $(date +%s%N)" >> "$FAKE_BUILD_LOG"
  # The gate must have deleted any old binary before it starts the build.
  [ ! -e "$out" ] || { [ -z "$FAKE_BUILD_LOG" ] || echo "stale-present $out" >> "$FAKE_BUILD_LOG"; }
  [ -z "$FAKE_BUILD_DECOY" ] || { printf '#!/bin/sh\\necho decoy\\n' > "$DEVD_TEST_RUN_CACHE/devd"; chmod +x "$DEVD_TEST_RUN_CACHE/devd"; }
  [ -z "$FAKE_BUILD_FAIL" ] || { echo "fake build failed" >&2; exit 1; }
  printf '#!/bin/sh\\necho gate-binary\\n' > "$out" && chmod +x "$out"
  [ -z "$FAKE_BUILD_LOG" ] || echo "build-end $(date +%s%N)" >> "$FAKE_BUILD_LOG"
  exit 0
fi
printf '%s\\n' "$*" >> "$FAKE_ARGS"
shift
files=""
while [ $# -gt 0 ]; do
  case "$1" in
    --preload|--timeout) shift 2 ;;
    --*) shift ;;
    *) files="$files $1"; shift ;;
  esac
done
rc=0
for f in $files; do
  # The gate lists the files itself: a directory here is a gate fault.
  [ -f "$f" ] || { echo "fake bun: not a file: $f" >&2; exit 9; }
  sh "$f" || rc=1
done
exit $rc
`;

export type Tree = {
  /** Test files by path under the root (test/unit/... or test/integration/...). */
  readonly files: Readonly<Record<string, string>>;
  /** Integration budgets in seconds, by path under test/integration/. */
  readonly budgets?: Readonly<Record<string, number>>;
  /** Replaces a constant in the copied script, such as TOTAL_BUDGET_S=1. */
  readonly constants?: Readonly<Record<string, number>>;
  /** The repo config (.devd/config.json) of the fake tree. */
  readonly config?: unknown;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** The real bun instead of the fake one (the files are then real tests). */
  readonly realBun?: boolean;
  /** Makes the root a git checkout, so the reports dir is <root>/.git/devd-test-run. */
  readonly git?: boolean;
  readonly lightFiles?: readonly string[];
  /** Rewrites the copied script, for a mutation of the gate. */
  readonly scriptEdit?: (script: string) => string;
  /**
   * Runs the gate once on the script as it is, then calls `reset` and runs it again on the
   * script after `scriptEdit`. Only the second run is reported. The first run fills the
   * binary cache of the git checkout (set `git`), so the second one builds nothing.
   */
  readonly warm?: { readonly reset: (root: string) => void };
  /** The deadline of each child the gate case starts (git and the gate), default GATE_MS. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly abortGraceMs?: number;
  /** Called with the gate's pid once it has started. */
  readonly started?: (pid: number) => void;
};

/**
 * The cases run at once, so their dirs live under one dir kept for the whole file (the
 * per-test temp dirs are removed when any one test ends).
 */
let casesDir: string | undefined;
let caseCount = 0;
export function caseDir(): string {
  casesDir ??= lastingTempDir("devd-gate-cases-", () => {
    casesDir = undefined;
  });
  const dir = join(casesDir, String(caseCount++));
  for (const sub of ["root", "tmp", "home"]) mkdirSync(join(dir, sub), { recursive: true });
  return dir;
}

/** The repo config of a fake tree, and the helper that reads it (when the base has one). */
function writeGateConfig(root: string, config: unknown): void {
  // A base without the helper runs the case with no limits command, so the test fails by assertion.
  if (existsSync(join(REPO_ROOT, "scripts/gate-limits.ts")))
    cpSync(join(REPO_ROOT, "scripts/gate-limits.ts"), join(root, "scripts/gate-limits.ts"));
  symlinkSync(join(REPO_ROOT, "src"), join(root, "src"));
  mkdirSync(join(root, ".devd"));
  writeFileSync(join(root, ".devd/config.json"), JSON.stringify(config));
  // The helper runs on the test's own bun, not on whatever bun the PATH holds.
  writeFileSync(
    join(root, "limits-cmd"),
    `#!/bin/sh\nexec "${process.execPath}" scripts/gate-limits.ts "$@"\n`,
  );
  chmodSync(join(root, "limits-cmd"), 0o755);
}

/** A base without the file runs the case without it, so the test fails by assertion. */
function copyWhenPresent(rel: string, root: string): void {
  if (existsSync(join(REPO_ROOT, rel))) cpSync(join(REPO_ROOT, rel), join(root, rel));
}

function childLimitMs(tree: Tree): number {
  return tree.timeoutMs ?? GATE_MS;
}

function editedScript(tree: Tree, script: string): string {
  return tree.scriptEdit?.(script) ?? script;
}

export async function gate(tree: Tree) {
  const limitMs = childLimitMs(tree);
  const dir = caseDir();
  const root = join(dir, "root");
  const systemTmp = join(dir, "tmp");
  const argsFile = join(dir, "args");
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "lint"));
  let script = readFileSync(join(REPO_ROOT, "scripts/test-run.sh"), "utf8");
  for (const [name, value] of Object.entries(tree.constants ?? {})) {
    script = script.replace(new RegExp(`^${name}=\\d+$`, "m"), `${name}=${value}`);
  }
  // A case that shrinks the total limit to seconds cannot also keep the real tier
  // budgets, so the startup sum check is cut from its copy of the script.
  if (tree.constants?.TOTAL_BUDGET_S !== undefined) {
    script = script.replace(
      /^\(\(UNIT_BUDGET_S \+ INTEGRATION_BUDGET_S <= TOTAL_BUDGET_S\)\) \|\| \{\n[^}]*\}\n/m,
      "",
    );
  }
  const scriptPath = join(root, "scripts/test-run.sh");
  writeFileSync(
    scriptPath,
    tree.warm === undefined ? (tree.scriptEdit?.(script) ?? script) : script,
  );
  cpSync(join(REPO_ROOT, "lint/test-tiers.ts"), join(root, "lint/test-tiers.ts"));
  copyWhenPresent("scripts/build-binary.sh", root);
  if (tree.config !== undefined) writeGateConfig(root, tree.config);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  const bun = join(root, "fake-bun");
  writeFileSync(bun, FAKE_BUN);
  chmodSync(bun, 0o755);
  if (tree.realBun === true) {
    mkdirSync(join(root, "test/unit"), { recursive: true });
    cpSync(join(REPO_ROOT, "test/unit/guard.ts"), join(root, "test/unit/guard.ts"));
  }
  for (const [path, text] of Object.entries(tree.files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const rows = Object.entries(tree.budgets ?? {}).map(([file, budget_s]) => ({
    file,
    why: "a fake integration file",
    budget_s,
    light: tree.lightFiles?.includes(file) ?? false,
  }));
  mkdirSync(join(root, "test/integration"), { recursive: true });
  writeFileSync(join(root, "test/integration/manifest.json"), JSON.stringify(rows));
  const home = join(dir, "home");
  if (tree.git === true) {
    await exec({
      cmd: "git",
      args: ["init", "-q", root],
      purpose: "test: a git checkout for the gate's reports",
      timeoutMs: limitMs,
      env: childEnv(home),
    });
  }
  // The clock read of the gate is the monotonic uptime in ms (centiseconds, then a 0), read in
  // the shell: a read then starts no perl. A case that sets its own clock overrides this one.
  const readClock = join(dir, "read-clock");
  const uptimeMs = ['echo "$', "{up%.*}$", '{up#*.}0"'].join("");
  writeFileSync(readClock, `#!/bin/sh\nread up _ < /proc/uptime\n${uptimeMs}\n`);
  chmodSync(readClock, 0o755);
  const clock = new SupervisedClock();
  const runGate = () =>
    run(
      {
        cmd: "bash",
        args: [join(root, "scripts/test-run.sh"), ...(tree.args ?? [])],
        purpose: "test: the test gate on a fake tree",
        timeoutMs: limitMs,
        ...(tree.abortGraceMs === undefined ? {} : { abortGraceMs: tree.abortGraceMs }),
        cwd: root,
        env: childEnv(home, {
          TMPDIR: systemTmp,
          // The build is always the fake one: a real compile is not what these cases test.
          DEVD_TEST_RUN_BUILD_BUN: bun,
          DEVD_TEST_RUN_BUN: tree.realBun === true ? process.execPath : bun,
          DEVD_TEST_RUN_LOAD: "0.5",
          DEVD_TEST_RUN_CORES: "8",
          // The host's memory limit must not lower the file count a case expects.
          DEVD_TEST_RUN_MEMORY_GIB: "64",
          // The repo's limits come from the fake tree's config, when it has one.
          DEVD_TEST_RUN_LIMITS_CMD: tree.config === undefined ? "true" : join(root, "limits-cmd"),
          DEVD_TEST_RUN_ADMIT_WAIT: "0",
          // The shared binary build is a stub that only creates the file.
          DEVD_TEST_RUN_BUILD_CMD: ': > "$1"',
          DEVD_TEST_RUN_CLOCK: process.platform === "linux" ? readClock : "",
          // No /proc snapshot: the cases below run under the load-average rule unless they set one.
          DEVD_TEST_RUN_SNAP_CMD: "false",
          FAKE_ARGS: argsFile,
          ...fileJobsFor(tree.env),
          ...tree.env,
        }),
      },
      {
        clock,
        logger: new MemoryLogger(clock),
        ...(tree.signal === undefined ? {} : { signal: tree.signal }),
        onSpawn: (pid) => {
          recordChild(pid);
          tree.started?.(pid);
        },
      },
    );
  if (tree.warm !== undefined) {
    const warmed = await runGate();
    if (!warmed.ok) throw new Error(`could not start the gate: ${warmed.error.kind}`);
    tree.warm.reset(root);
    writeFileSync(scriptPath, editedScript(tree, script));
  }
  const ran = await runGate();
  if (!ran.ok) throw new Error(`could not start the gate: ${ran.error.kind}`);
  const res = ran.value;
  return {
    code: res.exitCode,
    timedOut: res.timedOut,
    out: `${res.stdout}\n${res.stderr}`,
    root,
    /** What is left in the gate's system temp dir once it has ended. */
    left: readdirSync(systemTmp).sort(),
    bunArgs: existsSync(argsFile) ? readFileSync(argsFile, "utf8").split("\n").slice(0, -1) : [],
  };
}

export const UNIT_OK = { "test/unit/a.test.ts": "exit 0\n" };

/**
 * The budget of a fake file that ends at once. A file meant to pass has seconds to
 * spare; a file meant to be killed hangs until it is.
 */
export const QUICK_S = 10;

/**
 * Shell lines that wait, bounded (10 s), until `file` is written, and fail the file if
 * it never is: the handshake with a child the file started.
 */
export function awaitReady(file: string): string {
  return `i=0; while [ ! -s "${file}" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\n[ -s "${file}" ] || exit 7\n`;
}

/**
 * A perl one-liner that leaves the file's session, records itself the way the spawn
 * helper records a child (when `record`), drops the run marker (when `unmark`), writes
 * "pid start-second" to `ready`, then becomes `sleep 1000`.
 */
export function sessionChild(ready: string, opts: { record: boolean; unmark: boolean }): string {
  const record = opts.record
    ? 'open(R, ">>", $ENV{DEVD_TEST_RUN_PIDS}); print R "$$ ", time, "\\n"; close R; '
    : "";
  const env = opts.unmark ? "env -u DEVD_TEST_RUN " : "";
  return `${env}perl -MPOSIX -e 'POSIX::setsid(); ${record}open(F, ">", "${ready}.tmp"); print F "$$ ", time, " DEVD_TEST_RUN=", ($ENV{DEVD_TEST_RUN} // ""), "\\n"; close F; rename("${ready}.tmp", "${ready}"); exec "sleep", "1000"' &\n`;
}

/**
 * A clock command that prints the `now` file in `dir` (ms, 0 until written) and logs every value
 * it prints to `reads`. `setTo(ms)` is the shell that sets it, then waits, bounded to 10 s, until the
 * supervisor has read that value while the file still runs; else the file fails.
 */
export function fakeClock(dir: string) {
  const now = join(dir, "now");
  const reads = join(dir, "reads");
  const clock = join(dir, "clock.sh");
  writeFileSync(
    clock,
    `#!/bin/sh\nv=$(cat "${now}" 2>/dev/null || echo 0)\necho "$v" >> "${reads}"\necho "$v"\n`,
  );
  chmodSync(clock, 0o755);
  const setTo = (ms: number, count = 1) =>
    `echo ${ms} > "${now}"\ni=0; while [ "$(grep -cx ${ms} "${reads}" 2>/dev/null)" -lt ${count} ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\n[ "$(grep -cx ${ms} "${reads}")" -ge ${count} ] || exit 7\n`;
  return { path: clock, setTo };
}

/** The failure lines of the gate's report. */
export function failures(out: string): string[] {
  return out
    .slice(out.indexOf("test-run FAILED:"))
    .split("\n")
    .filter((l) => l.startsWith("  "));
}

/**
 * Tests that read /proc or need a quiet host run on Linux, where the gate runs. On macOS the
 * gate falls back to the load-average rule and the host is rarely quiet, so they are skipped.
 */
export const linuxOnly = process.platform === "linux" ? test.concurrent : test.concurrent.skip;

/** Load readings from a counter file: the first `n` calls print `first`, later ones `later`. */
export function loadCounter(file: string, first: string, later: string, n = 1): string {
  return `c=$(cat "${file}" 2>/dev/null || echo 0); c=$((c+1)); echo $c > "${file}"; if [ $c -le ${n} ]; then echo ${first}; else echo ${later}; fi`;
}

/**
 * The gate's hold-cap clock, on a file: the watchdog reads the seconds in it, and nothing
 * else moves it. `env` goes in the gate's environment; `set(s)` moves the clock; `setCmd(s)`
 * is the shell command that does the same, for a script the gate runs.
 */
export function holdClock() {
  const dir = caseDir();
  const file = join(dir, "hold-seconds");
  const command = join(dir, "hold-clock");
  writeFileSync(file, "0\n");
  writeFileSync(command, `#!/bin/sh\ncat "${file}"\n`);
  chmodSync(command, 0o755);
  // The new value is moved into place whole: a look never reads half a file.
  const setCmd = (seconds: number) =>
    `echo ${seconds} > "${file}.tmp" && mv "${file}.tmp" "${file}"`;
  return {
    env: { DEVD_TEST_RUN_HOLD_CLOCK: command, DEVD_TEST_RUN_HOLD_STEP: "0.02" },
    set: (seconds: number) => {
      writeFileSync(`${file}.tmp`, `${seconds}\n`);
      renameSync(`${file}.tmp`, file);
    },
    setCmd,
  };
}

export async function lockIsFree(lock: string): Promise<boolean> {
  const r = await exec({
    cmd: "flock",
    args: ["-n", lock, "true"],
    purpose: "test: probe whether the gate lock is free",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 10_000,
    env: childEnv(dirname(lock)),
  });
  return r.exitCode === 0;
}

/**
 * A process that holds the lock file `lock` with `line` as its holder record. Its pid is
 * in `<lock>.pid`; an unrelated child of it (without the lock) is in `<lock>.child`.
 * `stop` kills the whole process group.
 */
export async function holdLock(lock: string, line: string) {
  mkdirSync(dirname(lock), { recursive: true });
  const held = execHeld({
    cmd: "sh",
    args: [
      "-c",
      // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
      'exec >/dev/null 2>&1; exec 9>>"$1"; flock -n 9 || exit 1; printf "%s\\n" "$HOLD_LINE" > "$1"; echo $$ > "$1.pid"; sleep 600 9>&- & echo $! > "$1.child"; exec sleep 600',
      "_",
      lock,
    ],
    purpose: "test: a process that holds the gate lock",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 120_000,
    env: childEnv(dirname(lock), { HOLD_LINE: line }),
  });
  // The child file is written once the lock is held. (A probe with flock -n would take
  // the lock for a moment and could make the holder lose.)
  if (!(await pollUntil(() => existsSync(`${lock}.child`), 10_000))) {
    await held.cancel();
    await held.done;
    throw new Error("the lock holder never took the lock");
  }
  return {
    pid: () => Number(readFileSync(`${lock}.pid`, "utf8")),
    child: () => Number(readFileSync(`${lock}.child`, "utf8")),
    stop: async () => {
      await held.cancel();
      await held.done;
    },
  };
}

export function lockFile(): string {
  return join(caseDir(), "locks", "gate.lock");
}

export const NEVER: Record<string, number> = {
  TOTAL_BUDGET_S: 900,
  CEILING_S: 1000,
  INTEGRATION_BUDGET_S: 800,
};

/** True when the process `pid` has a running `flock` child: the gate is waiting for the lock. */
export async function hasFlockChild(pid: number): Promise<boolean> {
  const ps = await exec({
    cmd: "ps",
    args: ["-A", "-o", "ppid=,comm="],
    purpose: "test: look for the gate's flock child",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 10_000,
    env: childEnv(dirname(REPO_ROOT)),
  });
  return ps.stdout.split("\n").some((line) => {
    const [parent, command = ""] = line.trim().split(/\s+/);
    return Number(parent) === pid && command.endsWith("flock");
  });
}

// Bun starts at most 20 cases at once and the rest as they end: the slowest cases of this
// group come first, so they do not start late and set the length of the file.
