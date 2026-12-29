import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { Clock } from "../../core/clock.ts";
import { acquireLock, describeLockError } from "../../core/locks.ts";
import { err, ok, type Result } from "../../core/result.ts";
import type { SessionError, SessionSpec } from "../runner.ts";

/** Claude Code's own config file, which holds the per-project trust flag. */
export function claudeConfigPath(env: Readonly<Record<string, string | undefined>>): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir === undefined || dir === ""
    ? join(env.HOME ?? homedir(), ".claude.json")
    : join(dir, ".claude.json");
}

/** Only the keys devd changes are typed; every other key is kept as it was read. */
const ClaudeConfig = z.looseObject({
  projects: z.record(z.string(), z.looseObject({})).optional(),
});

const LOCK_TIMEOUT_MS = 30_000;

function readConfig(
  path: string,
): Result<{ json: z.infer<typeof ClaudeConfig>; mode: number }, string> {
  let text: string;
  let mode = 0o600;
  try {
    text = readFileSync(path, "utf8");
    mode = statSync(path).mode & 0o777;
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return ok({ json: {}, mode });
    return err(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    const parsed = ClaudeConfig.safeParse(JSON.parse(text));
    return parsed.success
      ? ok({ json: parsed.data, mode })
      : err(`${path}: ${z.prettifyError(parsed.error)}`);
  } catch (e) {
    return err(`${path} is not JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Claude Code keys trust by the resolved path, so a symlinked alias is resolved first. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Marks exactly `worktree` as trusted in Claude Code's config (`hasTrustDialogAccepted`
 * is kept per git root, and each worktree is its own), so an unattended session never
 * waits on the trust prompt. The read-change-write runs under a devd file lock, and the
 * new file replaces the old one by rename, so a reader never sees half a file.
 */
export async function trustWorktree(
  worktree: string,
  deps: {
    readonly configPath: string;
    readonly lockPath: string;
    readonly clock: Clock;
    /** Test seam: runs between the read and the write. */
    readonly beforeWrite?: () => Promise<void>;
  },
): Promise<Result<void, string>> {
  const lock = await acquireLock(deps.lockPath, { timeoutMs: LOCK_TIMEOUT_MS }, deps);
  if (!lock.ok) return err(describeLockError(lock.error));
  try {
    const read = readConfig(deps.configPath);
    if (!read.ok) return read;
    const { json, mode } = read.value;
    // A file without a `projects` key gets one entry, the shape Claude Code writes itself.
    // A `projects` that is null or not an object fails the schema and stays unchanged.
    const projects = json.projects ?? {};
    const path = canonical(worktree);
    projects[path] = { ...projects[path], hasTrustDialogAccepted: true };
    await deps.beforeWrite?.();
    try {
      // A config folder that does not exist yet is made, as Claude Code makes it.
      mkdirSync(dirname(deps.configPath), { recursive: true });
      const temp = `${deps.configPath}.devd-${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify({ ...json, projects }, null, 2)}\n`, { mode });
      renameSync(temp, deps.configPath);
    } catch (e) {
      return err(`cannot write ${deps.configPath}: ${e instanceof Error ? e.message : String(e)}`);
    }
    return ok(undefined);
  } finally {
    lock.value.release();
  }
}

/**
 * The clone root of a worktree: the parent of the git common dir. Null when `cwd` is
 * not in a git repository.
 */
function cloneRoot(cwd: string): string | null {
  const dotGit = join(cwd, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return cwd;
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
    if (m?.[1] === undefined) return null;
    const gitDir = resolve(cwd, m[1].trim());
    let common = gitDir;
    try {
      const rel = readFileSync(join(gitDir, "commondir"), "utf8").trim();
      common = isAbsolute(rel) ? rel : resolve(gitDir, rel);
    } catch {
      // No commondir file: the gitdir is the common dir.
    }
    return basename(common) === ".git" ? dirname(common) : null;
  } catch {
    return null;
  }
}

/**
 * Trusts the folders a Claude session opens: its working folder and, when that is a
 * worktree, the clone root too. Both runners call this before each launch, so no
 * session waits on the trust prompt. A clone added after `devd init` has no entry yet.
 */
export async function trustSessionFolder(
  spec: Pick<SessionSpec, "cwd" | "env">,
  lockDir: string,
  clock: Clock,
  trust: typeof trustWorktree = trustWorktree,
): Promise<Result<void, SessionError>> {
  mkdirSync(lockDir, { recursive: true });
  const deps = {
    configPath: claudeConfigPath(spec.env),
    lockPath: join(lockDir, "claude-config.lock"),
    clock,
  };
  const root = cloneRoot(spec.cwd);
  for (const path of root === null || root === spec.cwd ? [spec.cwd] : [root, spec.cwd]) {
    const trusted = await trust(path, deps);
    if (!trusted.ok) return err({ kind: "trust-failed", detail: trusted.error });
  }
  return ok(undefined);
}
