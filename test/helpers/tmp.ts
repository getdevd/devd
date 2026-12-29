import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = [];

/** A fresh temp directory, removed after the current test (test/setup.ts runs the removal). */
export function tempDir(prefix = "devd-test-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

/**
 * A fresh temp directory with an empty `.git`: a repo command run in it stays in it, as in a
 * caller's checkout, instead of moving to the card's repo folder.
 */
export function checkoutDir(prefix?: string): string {
  return markCheckout(tempDir(prefix));
}

/** `dir`, given an empty `.git` when it has none: a checkout a repo command stays in. */
export function markCheckout(dir: string): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  return dir;
}

/**
 * A fresh temp directory for tmux sockets. A socket path over 103 bytes fails on macOS, and
 * the gate's temp directory there is already about 80. So when the temp directory is long,
 * this one is made in /tmp, with a short name; the room left holds `tmux-<uid>/<socket>`.
 */
export function tmuxTempDir(): string {
  const base = realpathSync(tmpdir());
  const dir = realpathSync(mkdtempSync(join(Buffer.byteLength(base) > 40 ? "/tmp" : base, "dt-")));
  made.push(dir);
  return dir;
}

/**
 * A fresh temp directory that outlives the current test, for something a test file
 * builds once and shares (a compiled binary, a template repo). It is removed after the
 * file's last test (test/setup.ts); `forget` runs then, so the caller drops its cache
 * and a later file builds again. The only other place a temp path is made.
 */
export function lastingTempDir(prefix: string, forget: () => void): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  // The new directory's own change time is "now" on the file system's clock.
  if (prefix === SWEPT_PREFIX) sweepStale(tmpdir(), prefix, statSync(dir).mtimeMs, dir);
  lasting.push({ dir, forget });
  removeOnExit();
  return dir;
}

const lasting: { dir: string; forget: () => void }[] = [];

/** The prefix of the scratch copies a mutation run makes. */
const SWEPT_PREFIX = "devd-mutate-";
/** A leaked copy older than this has no live run: a newer one may belong to another run. */
const STALE_MS = 60 * 60 * 1000;

/** Removes the `prefix*` directories in `root` that were last changed over an hour before `now`, but not `keep`. */
function sweepStale(root: string, prefix: string, now: number, keep: string): void {
  try {
    for (const name of readdirSync(root)) {
      if (!name.startsWith(prefix)) continue;
      const path = join(root, name);
      if (path === keep) continue;
      try {
        const info = statSync(path);
        if (info.isDirectory() && now - info.mtimeMs > STALE_MS) {
          rmSync(path, { recursive: true, force: true });
        }
      } catch {
        // A sweep error never changes a test result.
      }
    }
  } catch {
    // An unreadable temp directory has nothing to sweep.
  }
}

/** Removes every lasting directory without calling its maker: the process is ending. */
function removeAllNow(): void {
  for (const { dir } of lasting) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A removal error never changes a test result.
    }
  }
}

let exitHooked = false;

/** Once per process: remove the lasting directories on exit, SIGINT and SIGTERM. */
function removeOnExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", removeAllNow);
  process.on("SIGINT", () => {
    removeAllNow();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    removeAllNow();
    process.exit(143);
  });
}

/** Removes every lasting temp directory and tells its maker. */
export function removeLastingTempDirs(): void {
  for (const { dir, forget } of lasting.splice(0)) {
    forget();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Removes every temp directory made since the last call. */
export function removeTempDirs(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** The stderr text without the line that names the live output file of a verify run. */
export function withoutLiveOutputLine(text: string): string {
  return text.replace(/^devd verify: all command output is written to .*\n/gm, "");
}
