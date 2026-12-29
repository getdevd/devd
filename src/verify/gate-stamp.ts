/**
 * The gate-pass stamp: a passing full run of scripts/lint.sh or scripts/test-run.sh leaves a
 * record under `.devd/`, and `devd verify` skips the same command when the record still
 * describes the tree and the way the command would run. The stamp holds what the command
 * ran on (head, tree, a clean tree), how it ran (the command, the DEVD_TEST_RUN_* and
 * DEVD_LINT_* variables, PATH, BUN_OPTIONS, the executable, the bun version, the timeout
 * and the job cap) and what it left (the overrun and load lines the verify reports read).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { OVERRUN_ENV } from "./overrun.ts";

export type Which = "lint" | "test";

/** The variable that turns the stamp off for verify. */
export const NO_STAMP_ENV = "DEVD_VERIFY_NO_STAMP";

/** Where the stamp of a command is, relative to the worktree root. */
export const stampFile = (which: Which) => join(".devd", `gate-stamp-${which}.json`);

/** Where a run records its start state until it ends. */
export const beginFile = (which: Which) => join(".devd", `gate-begin-${which}.json`);

/** The package script that `bun run` starts for each command, and the script it must run to be the same command. */
const PACKAGE_SCRIPT: Record<Which, { name: string; runs: string }> = {
  lint: { name: "lint", runs: "bash scripts/lint.sh" },
  test: { name: "test:gate", runs: "bash scripts/test-run.sh" },
};

/**
 * The spellings of the command that the run answers for: the script itself, and `bun run <name>`
 * only when package.json maps that name to the script, so another spelling is never taken for it.
 */
export function entryArgv(
  which: Which,
  packageScripts: Readonly<Record<string, string>>,
): (readonly string[])[] {
  const { name, runs } = PACKAGE_SCRIPT[which];
  const direct: readonly string[] = runs.split(" ");
  return packageScripts[name] === runs ? [direct, ["bun", "run", name]] : [direct];
}

/**
 * True when every `&&` part of the command is a spelling of the repo's own lint or test gate.
 * Such a command must pass before the change, so it cannot be a condition for a start.
 */
export function isGateCommand(
  command: string,
  packageScripts: Readonly<Record<string, string>>,
): boolean {
  const spellings = [...entryArgv("lint", packageScripts), ...entryArgv("test", packageScripts)];
  const parts = command.split("&&").map((p) => p.trim().split(/\s+/));
  return parts.every((argv) =>
    spellings.some((s) => s.length === argv.length && s.every((w, i) => w === argv[i])),
  );
}

/**
 * Variables that verify itself injects, and the ones scripts/lint.sh sets for its own
 * supervisor: they are not part of the key.
 */
const INJECTED = new Set([
  OVERRUN_ENV,
  "DEVD_TEST_LOAD_FILE",
  "DEVD_VERIFY_PID",
  "DEVD_TEST_RUN_JOBS",
  "DEVD_LINT_SUPERVISED",
  "DEVD_LINT_OUT",
]);

const TreeStateSchema = z.object({ head: z.string(), tree: z.string(), clean: z.boolean() });
/** The state of the tree: commit, tree id and whether `git status --porcelain` is empty. */
export type TreeState = z.infer<typeof TreeStateSchema>;

/** What a run left for verify to read, and how it ended. */
const StoredRunSchema = z.object({
  exitCode: z.number().nullable(),
  timedOut: z.boolean(),
  signal: z.string().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  /** The 1-minute load taken when the budget ran out, else null. */
  sampled: z.number().nullable(),
  /** The 1-minute load taken when the step started; absent in a stamp from before it was kept. */
  startSampled: z.number().nullable().optional(),
  overrun: z.string(),
  load: z.string(),
});

/** How the command runs: all of it must match for a stamp to be reused. */
export type Setting = {
  readonly argv_hash: string;
  readonly env: Readonly<Record<string, string>>;
  readonly command_timeout_ms: number;
  readonly test_jobs: number | null;
  readonly path: string;
  readonly bun_options: string;
  readonly executable: string;
  readonly bun_version: string;
};

const StampSchema = z.object({
  which: z.enum(["lint", "test"]),
  /** Every spelling of the command that the run answers for. */
  argv_hashes: z.array(z.string()),
  state: TreeStateSchema,
  /** The settings of the run; the executable each spelling of the command resolves to is by its hash. */
  setting: z.object({
    env: z.record(z.string(), z.string()),
    command_timeout_ms: z.number(),
    test_jobs: z.number().nullable(),
    path: z.string(),
    bun_options: z.string(),
    bun_version: z.string(),
    executables: z.record(z.string(), z.string()),
  }),
  run: StoredRunSchema,
});
export type Stamp = z.infer<typeof StampSchema>;

export const argvHash = (argv: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify(argv)).digest("hex");

/** The DEVD_TEST_RUN_* and DEVD_LINT_* variables that are set, without the ones verify injects. */
export function stampEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(env).sort()) {
    const value = env[name];
    if (value === undefined || INJECTED.has(name)) continue;
    if (name.startsWith("DEVD_TEST_RUN_") || name.startsWith("DEVD_LINT_")) out[name] = value;
  }
  return out;
}

/**
 * PATH without the `node_modules/.bin` entries that `bun run` puts in front: a pass recorded
 * under `bun run lint` and a check from a plain shell then see the same search path.
 */
function searchPath(path: string): string {
  return path
    .split(":")
    .filter((dir) => !dir.endsWith("/node_modules/.bin"))
    .join(":");
}

/** Why `stamp` cannot stand for a run now, or null when it can. */
export function mismatch(stamp: Stamp, now: TreeState, want: Setting): string | null {
  if (stamp.state.head !== now.head) return "head";
  if (stamp.state.tree !== now.tree) return "tree";
  if (!now.clean || !stamp.state.clean) return "unclean tree";
  if (!stamp.argv_hashes.includes(want.argv_hash)) return "command";
  const have = stamp.setting;
  if (JSON.stringify(have.env) !== JSON.stringify(want.env)) return "environment";
  if (have.command_timeout_ms !== want.command_timeout_ms) return "command_timeout_ms";
  if (have.test_jobs !== want.test_jobs) return "test_jobs";
  if (searchPath(have.path) !== searchPath(want.path)) return "PATH";
  if (have.bun_options !== want.bun_options) return "BUN_OPTIONS";
  if (have.executables[want.argv_hash] !== want.executable) return "executable";
  if (have.bun_version !== want.bun_version) return "bun version";
  return null;
}

/** Whether a pass that began at `began` and ended at `ended` may leave a stamp: nothing moved and the tree is clean. */
export function stampable(began: TreeState, ended: TreeState): boolean {
  return began.clean && ended.clean && began.head === ended.head && began.tree === ended.tree;
}

/** The stamp in the file, or null when it is absent or not a stamp. */
export function readStamp(root: string, which: Which): Stamp | null {
  try {
    const parsed = StampSchema.safeParse(
      JSON.parse(readFileSync(join(root, stampFile(which)), "utf8")),
    );
    return parsed.success && parsed.data.which === which ? parsed.data : null;
  } catch {
    return null;
  }
}

export function writeStamp(root: string, stamp: Stamp): void {
  const file = join(root, stampFile(stamp.which));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(stamp, null, 2)}\n`);
}

export function removeStamp(root: string, which: Which): void {
  rmSync(join(root, stampFile(which)), { force: true });
}

/** The text of a file, or "" when it is absent. */
export function readText(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}
