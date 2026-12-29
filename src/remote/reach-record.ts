import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/**
 * Whether ssh could start a command on a machine, kept on disk so every devd process sees it.
 * Each `devd poll` pass is its own process, so a fact kept only in memory is lost at once.
 *
 * A call writes one new file and never changes an existing one: `s-<end>` for a call whose
 * command started, `f-<begin>-<end>` (holding the detail) for one whose command did not. A writer
 * deletes only smaller files of its own kind, so the newest of each kind always survives, in any
 * order of writes and deletes. A file that cannot be read or written counts as absent: the record
 * only saves calls.
 */

/** How long a call whose command did not start holds later worker calls to that machine. */
export const HOLD_MS = 5 * 60_000;

/** The largest started end time this process saw per directory: a failed write still counts. */
const seen = new Map<string, number>();

/** Clears the process memory. Tests only. */
export function resetReachMemory(): void {
  seen.clear();
}

function dirOf(home: string, alias: string): string {
  return join(home, "reach", encodeURIComponent(alias));
}

function parse(name: string): { s: number } | { f: number; end: number } | null {
  const s = /^s-(\d+)$/.exec(name);
  if (s !== null) return { s: Number(s[1]) };
  const f = /^f-(\d+)-(\d+)$/.exec(name);
  if (f !== null) return { f: Number(f[1]), end: Number(f[2]) };
  return null;
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function readable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function publish(dir: string, name: string, body: string, key: (n: string) => number | null) {
  try {
    // The umask may strip the owner's bits from a made directory, so each is set again.
    if (mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined) {
      chmodSync(dirname(dir), 0o700);
      chmodSync(dir, 0o700);
    }
    const tmp = join(dir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
    writeFileSync(tmp, body);
    renameSync(tmp, join(dir, name));
  } catch {
    return;
  }
  const own = key(name);
  if (own === null) return;
  for (const other of list(dir)) {
    const at = key(other);
    if (at === null || at >= own) continue;
    try {
      unlinkSync(join(dir, other));
    } catch {
      // Another writer removed it first, or the directory is read-only: both are harmless.
    }
  }
}

const startedKey = (n: string): number | null => {
  const p = parse(n);
  return p !== null && "s" in p ? p.s : null;
};
const failedKey = (n: string): number | null => {
  const p = parse(n);
  return p !== null && "f" in p ? p.f : null;
};

/** Notes that a call to the machine started its command, at `end`. */
export function noteStarted(home: string, alias: string, end: number): void {
  const dir = dirOf(home, alias);
  seen.set(dir, Math.max(seen.get(dir) ?? 0, end));
  publish(dir, `s-${end}`, "", startedKey);
}

/** Notes that a call begun at `begin` ended at `end` without starting its command. */
export function noteFailed(
  home: string,
  alias: string,
  begin: number,
  end: number,
  detail: string,
): void {
  publish(dirOf(home, alias), `f-${begin}-${end}`, detail, failedKey);
}

/** The largest readable started end time on disk and the failure with the largest begin. */
function scan(dir: string): {
  started: number;
  failed: { begin: number; end: number; name: string } | null;
} {
  let started = 0;
  let failed: { begin: number; end: number; name: string } | null = null;
  for (const name of list(dir)) {
    const p = parse(name);
    if (p === null) continue;
    if (!("s" in p)) {
      if (failed === null || p.f > failed.begin) failed = { begin: p.f, end: p.end, name };
    } else if (p.s > started && readable(join(dir, name))) started = p.s;
  }
  return { started, failed };
}

/**
 * Why worker calls to the machine are held now, or null. Held when the newest call that did not
 * start its command ended less than HOLD_MS ago and began after the last started call ended.
 */
export function heldReason(home: string, alias: string, now: number): string | null {
  const dir = dirOf(home, alias);
  const { started, failed } = scan(dir);
  const last = Math.max(started, seen.get(dir) ?? 0);
  if (failed === null || failed.begin <= last || now - failed.end >= HOLD_MS) return null;
  let detail: string;
  try {
    detail = readFileSync(join(dir, failed.name), "utf8").trim();
  } catch {
    // Unreadable, or pruned by a newer failure since the listing: counts as absent.
    return null;
  }
  const ago = Math.max(0, Math.round((now - failed.end) / 1000));
  return `${alias} did not start a command ${ago} s ago: ${detail || "no detail"}`;
}
