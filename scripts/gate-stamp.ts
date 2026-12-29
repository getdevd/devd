/**
 * The writer of the gate-pass stamp (see src/verify/gate-stamp.ts), run by scripts/lint.sh and
 * scripts/test-run.sh from the repo root:
 *
 *   bun scripts/gate-stamp.ts begin <lint|test>    deletes the old stamp and records the tree state
 *   bun scripts/gate-stamp.ts finish <lint|test>   after a pass: writes the stamp, if nothing moved
 *   bun scripts/gate-stamp.ts check <lint|test> <command...>
 *                                                  exit 0 when the stamp stands for <command> on
 *                                                  this tree; a test stamp restores its load and
 *                                                  overrun files
 *
 * `finish` writes nothing when the head, the tree id or the cleanliness differs from `begin`.
 * Untracked and changed files count, except the git-ignored `.devd/` of the devd tools.
 */
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { systemClock } from "../src/core/clock.ts";
import { loadRepoConfig, repoConfigPath } from "../src/core/config.ts";
import { MemoryLogger } from "../src/core/log.ts";
import { run } from "../src/core/run.ts";
import {
  argvHash,
  beginFile,
  entryArgv,
  mismatch,
  readStamp,
  readText,
  removeStamp,
  type Stamp,
  stampable,
  stampEnv,
  type TreeState,
  type Which,
  writeStamp,
} from "../src/verify/gate-stamp.ts";
import { LOAD_FILE, resolveTestJobs } from "../src/verify/load.ts";
import { OVERRUN_FILE } from "../src/verify/overrun.ts";

const deps = { clock: systemClock, logger: new MemoryLogger(systemClock) };

async function git(root: string, args: string[]): Promise<string | null> {
  const res = await run(
    { cmd: "git", args, purpose: "gate-stamp: git", timeoutMs: 30_000, cwd: root },
    deps,
  );
  return res.ok && res.value.exitCode === 0 ? res.value.stdout : null;
}

async function treeState(root: string): Promise<TreeState | null> {
  const head = await git(root, ["rev-parse", "HEAD"]);
  const tree = await git(root, ["rev-parse", "HEAD^{tree}"]);
  const status = await git(root, ["status", "--porcelain", "--", ".", ":(exclude).devd"]);
  if (head === null || tree === null || status === null) return null;
  return { head: head.trim(), tree: tree.trim(), clean: status.trim() === "" };
}

/** The stamp of a pass that began at `began` and ended at `ended`. */
/** The `scripts` of package.json, or none when it cannot be read. */
function packageScripts(root: string): Record<string, string> {
  try {
    const parsed = z
      .object({ scripts: z.record(z.string(), z.string()).default({}) })
      .safeParse(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
    return parsed.success ? parsed.data.scripts : {};
  } catch {
    return {};
  }
}

async function buildStamp(
  root: string,
  which: Which,
  ended: TreeState,
  env: Record<string, string>,
): Promise<Stamp | null> {
  const common =
    (await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) ?? "";
  const config = loadRepoConfig(repoConfigPath(root, common.trim()));
  if (!config.ok) return null;
  const jobs = resolveTestJobs(env, config.value.verify?.test_jobs);
  const argvs = entryArgv(which, packageScripts(root));
  const hashes = argvs.map(argvHash);
  const executables = Object.fromEntries(
    argvs.map((argv, i) => [hashes[i] ?? "", Bun.which(argv[0] ?? "") ?? ""]),
  );
  const isTest = which === "test";
  return {
    which,
    argv_hashes: hashes,
    state: ended,
    setting: {
      env: stampEnv(env),
      command_timeout_ms: config.value.command_timeout_ms,
      test_jobs: isTest && jobs.ok ? jobs.value : null,
      path: env.PATH ?? "",
      bun_options: env.BUN_OPTIONS ?? "",
      bun_version: Bun.version,
      executables,
    },
    run: {
      exitCode: 0,
      timedOut: false,
      signal: null,
      stdout: "",
      stderr: "",
      sampled: null,
      overrun: isTest ? readText(join(root, OVERRUN_FILE)) : "",
      load: isTest ? readText(join(root, LOAD_FILE)) : "",
    },
  };
}

/** The environment variables a stamp depends on: the gate and lint settings, PATH and BUN_OPTIONS. Nothing else is kept. */
function plainEnv(): Record<string, string> {
  const all = Object.fromEntries(
    Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  const kept: Record<string, string> = { PATH: all.PATH ?? "", BUN_OPTIONS: all.BUN_OPTIONS ?? "" };
  // The job cap is kept raw: the stamp holds the effective cap, and the key leaves the variable out.
  if (all.DEVD_TEST_RUN_JOBS !== undefined) kept.DEVD_TEST_RUN_JOBS = all.DEVD_TEST_RUN_JOBS;
  return { ...stampEnv(all), ...kept };
}

/** What `begin` keeps: the tree state and the environment the run started with (the run may change its own). */
type Began = { state: TreeState; env: Record<string, string> };

async function begin(root: string, which: Which): Promise<void> {
  removeStamp(root, which);
  rmSync(join(root, beginFile(which)), { force: true });
  const state = await treeState(root);
  mkdirSync(join(root, ".devd"), { recursive: true });
  const began: Began | null = state === null ? null : { state, env: plainEnv() };
  if (began !== null)
    writeFileSync(join(root, beginFile(which)), `${JSON.stringify(began, null, 2)}\n`);
}

async function finish(root: string, which: Which): Promise<void> {
  let began: Began;
  try {
    began = JSON.parse(readFileSync(join(root, beginFile(which)), "utf8"));
  } catch {
    return;
  }
  rmSync(join(root, beginFile(which)), { force: true });
  const ended = await treeState(root);
  if (ended === null || !stampable(began.state, ended)) return;
  const stamp = await buildStamp(root, which, ended, began.env);
  if (stamp !== null) writeStamp(root, stamp);
}

/**
 * Whether the stamp stands for `argv` on the tree now, with every setting the same. The head is
 * not compared: a squash merge of the verified head is a new commit with the same tree.
 */
async function check(root: string, which: Which, argv: readonly string[]): Promise<number> {
  const stamp = readStamp(root, which);
  const now = await treeState(root);
  const built = now === null ? null : await buildStamp(root, which, now, plainEnv());
  if (stamp === null || now === null || built === null) return 1;
  const hash = argvHash(argv);
  const { executables, ...setting } = built.setting;
  const want = { ...setting, argv_hash: hash, executable: executables[hash] ?? "" };
  const why = mismatch(stamp, { ...now, head: stamp.state.head }, want);
  if (why !== null || stamp.run.exitCode !== 0 || stamp.run.timedOut) {
    process.stderr.write(`gate-stamp: no ${which} pass to reuse: ${why ?? "not a pass"}\n`);
    return 1;
  }
  if (which === "test") {
    writeFileSync(join(root, OVERRUN_FILE), stamp.run.overrun);
    writeFileSync(join(root, LOAD_FILE), stamp.run.load);
  }
  return 0;
}

async function main(): Promise<number> {
  const [verb, which, ...argv] = process.argv.slice(2);
  if (which !== "lint" && which !== "test") return 2;
  const root = realpathSync(process.cwd());
  if (verb === "check" && argv.length > 0) return check(root, which, argv);
  if (verb === "begin") await begin(root, which);
  else if (verb === "finish") await finish(root, which);
  else return 2;
  return 0;
}

process.exit(await main());
