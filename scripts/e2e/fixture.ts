/**
 * A pinned, disposable checkout for the e2e harness. `prepare` clones the repo at a
 * fixed commit, installs its dependencies with network (phase 1) and runs its tests
 * with the network blocked (phase 2). `reset` puts a checkout back to the pinned
 * commit. Every process goes through the injected `run`. The module creates no HOME
 * and never touches $HOME/.devd.
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface FixtureManifest {
  repo: string;
  /** The writable fork the harness clones and resets: `owner/name`, or a path or URL. */
  fork?: string;
  /** Informational only: `sha` is the pin that is checked. */
  tag: string;
  sha: string;
  install: string[];
  test: string[];
  limit_s: number;
}

export interface RunOpts {
  cwd?: string;
  /** Kill the process after this many seconds. */
  timeout_s?: number;
}

export interface RunResult {
  exit: number;
  stdout: string;
  stderr: string;
  timed_out?: boolean;
  /** Wall time of the process. */
  seconds: number;
}

export type Run = (argv: string[], opts?: RunOpts) => Promise<RunResult>;

export interface PhaseRecord {
  exit: number;
  seconds: number;
  log_path: string;
}

export interface PrepareResult {
  phase1: PhaseRecord;
  phase2: PhaseRecord;
}

export type Platform = NodeJS.Platform;

/** The one place the platform is read; `prepare` takes it as a parameter. */
export function currentPlatform(): Platform {
  return process.platform;
}

export const NETWORK_BLOCK = ["unshare", "-rn", "--"];

/**
 * The darwin sandbox profile: allow all, deny every network operation, then allow
 * loopback only. It never allows `network*` with a local ip: that let an outside
 * connection through.
 */
export const DARWIN_PROFILE = [
  "(version 1)",
  "(allow default)",
  "(deny network*)",
  '(allow network-outbound (remote ip "localhost:*"))',
  '(allow network-bind (local ip "localhost:*"))',
  '(allow network-inbound (local ip "localhost:*"))',
].join("\n");

/** The command prefix that blocks the network on `platform`. */
export function networkBlock(platform: Platform): string[] {
  if (platform === "darwin") return ["sandbox-exec", "-p", DARWIN_PROFILE];
  return NETWORK_BLOCK;
}

/** The phase 2 test command for `platform`: loopback is already up on darwin. */
export function testCommand(manifest: FixtureManifest, platform: Platform): string[] {
  if (platform !== "darwin") return manifest.test;
  return manifest.test.map((arg) => arg.replace(/^\s*ip link set lo up\s*&&\s*/, ""));
}

async function must(run: Run, argv: string[], cwd?: string): Promise<RunResult> {
  const r = await run(argv, cwd === undefined ? {} : { cwd });
  if (r.exit !== 0) {
    throw new Error(`${argv.slice(0, 2).join(" ")} failed with exit ${r.exit}: ${r.stderr.trim()}`);
  }
  return r;
}

async function phase(
  run: Run,
  argv: string[],
  dir: string,
  name: string,
  timeout_s?: number,
): Promise<{ record: PhaseRecord; seconds: number; timed_out: boolean }> {
  const r = await run(argv, timeout_s === undefined ? { cwd: dir } : { cwd: dir, timeout_s });
  const log_path = join(dir, ".fixture-logs", `${name}.log`);
  mkdirSync(dirname(log_path), { recursive: true });
  writeFileSync(log_path, `$ ${argv.join(" ")}\n${r.stdout}${r.stderr}\n[exit ${r.exit}]\n`);
  return {
    record: { exit: r.exit, seconds: r.seconds, log_path },
    seconds: r.seconds,
    timed_out: r.timed_out === true,
  };
}

/** Where `prepare` clones from: the fork when the manifest has one, else the repo. */
export function cloneUrl(manifest: FixtureManifest): string {
  const src = manifest.fork ?? manifest.repo;
  if (/^[\w.-]+\/[\w.-]+$/.test(src)) return `https://github.com/${src}.git`;
  return src;
}

/** Clone, pin, install (network), then test (no network). */
export async function prepare(
  manifest: FixtureManifest,
  dir: string,
  run: Run,
  platform: Platform = currentPlatform(),
): Promise<PrepareResult> {
  await must(run, ["git", "clone", cloneUrl(manifest), dir]);
  await must(run, ["git", "checkout", manifest.sha], dir);
  const head = (await must(run, ["git", "rev-parse", "HEAD"], dir)).stdout.trim();
  if (head !== manifest.sha) {
    throw new Error(`fixture sha mismatch: want ${manifest.sha}, got ${head}`);
  }

  const one = await phase(run, manifest.install, dir, "phase1");
  if (one.record.exit !== 0) {
    throw new Error(`phase 1 failed with exit ${one.record.exit}: see ${one.record.log_path}`);
  }

  if (platform === "darwin") {
    const have = await run(["sh", "-c", "command -v sandbox-exec"], { cwd: dir });
    if (have.exit !== 0) throw new Error("missing dependency: sandbox-exec");
  }
  const block = networkBlock(platform);
  const probe = await run([...block, "true"], { cwd: dir });
  if (probe.exit !== 0) throw new Error("no network block available");

  const two = await phase(
    run,
    [...block, ...testCommand(manifest, platform)],
    dir,
    "phase2",
    manifest.limit_s,
  );
  if (two.timed_out || two.seconds > manifest.limit_s) throw new Error("phase 2 timed out");
  return { phase1: one.record, phase2: two.record };
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** The resolved `dir` when it is a disposable path, else a throw. */
export function assertDisposable(dir: string): string {
  const target = real(dir);
  const devdHome = real(join(process.env.HOME ?? homedir(), ".devd"));
  const roots = [real(tmpdir())];
  const envRoot = process.env.DEVD_FIXTURE_ROOT;
  if (envRoot !== undefined && envRoot !== "") {
    const r = real(envRoot);
    // A root inside $HOME/.devd is ignored: the refusal wins.
    if (r !== devdHome && !inside(r, devdHome)) roots.push(r);
  }
  if (
    !roots.some((root) => inside(target, root)) ||
    target === devdHome ||
    inside(target, devdHome)
  ) {
    throw new Error("refused: dir is not disposable");
  }
  return target;
}

/** Set the checkout back to the pinned commit and remove untracked files. */
export async function reset(manifest: FixtureManifest, dir: string, run: Run): Promise<void> {
  const target = assertDisposable(dir);
  await must(run, ["git", "checkout", "--force", manifest.sha], target);
  await must(run, ["git", "reset", "--hard", manifest.sha], target);
  await must(run, ["git", "clean", "-ffdx"], target);
}
