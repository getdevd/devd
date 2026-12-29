import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type CompressOptions, compressLater } from "../core/compress-later.ts";
import type { Store } from "../core/store.ts";

/** The verified backups that stay; older ones are deleted. */
export const BACKUPS_KEPT = 3;

/** The backup job starts at once and checks the new file with `gzip -t` before it publishes it. */
const BACKUP_COMPRESS: CompressOptions = { delaySeconds: 0, verify: true };

/**
 * What `dbSafetyDaily` runs for each plain backup when `deps.compress` is not given. Production
 * starts a detached job; a test run swaps it for one that waits for the job (test/setup.ts), as
 * `hostLoad.read` is swapped.
 */
export const backupCompress: { run: (file: string) => void } = {
  run: (file) => compressLater(file, BACKUP_COMPRESS),
};

/** The step runs again only when the newest run is this old. */
const INTERVAL_MS = 6 * 60 * 60 * 1000;

const RAN_EVENT = "db-safety.ran";

/** A backup file name: `devd-` and the UTC time to the second, plain or `.gz`. Only such files are ours to delete. */
const BACKUP_NAME = /^devd-(\d{8}T\d{6}Z)\.db(\.gz)?$/;

export type DbSafetyDeps = {
  readonly store: Store;
  /** `~/.devd/backups`. */
  readonly backupDir: string;
  readonly now: number;
  /** The running devd version; the run event records it. It is no reason to run. */
  readonly version: string;
  /** Starts the compress job of one plain backup. The default is the shared detached job. */
  readonly compress?: (file: string) => void;
};

export type DbSafetyResult = "skipped" | "ok" | "failed";

/** `PRAGMA integrity_check` of the file at `path`, read-only. True only when it returns `ok`. */
export function integrityOk(path: string): boolean {
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const rows = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
    return rows.length === 1 && rows[0]?.integrity_check === "ok";
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/** The suffix of a backup that is not yet checked. */
const TEMP_SUFFIX = ".tmp";

/** Deletes the unchecked backups that an earlier killed pass left. */
function dropTemps(dir: string): void {
  for (const n of readdirSync(dir))
    if (n.endsWith(TEMP_SUFFIX) && BACKUP_NAME.test(n.slice(0, -TEMP_SUFFIX.length)))
      rmSync(join(dir, n), { force: true });
}

function stamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

/** Tells the owner once of a failed check. It names the file and the check, never a row value. */
function alarm(store: Store, file: string, check: string): void {
  store.addMessageWithEvent(
    {
      kind: "db-check-failed",
      type: "message",
      from: "devd",
      to: "owner",
      text: `BLOCKED: devd database check failed: ${check} of ${file} did not pass; ops must check and restore from ~/.devd/backups`,
      class: "BLOCKED",
      owner_must_clear: true,
    },
    { kind: "db-safety.failed", data: { file, check } },
  );
}

/**
 * Keeps the newest `BACKUPS_KEPT` backup times and deletes the older ones. The plain and the
 * compressed file of one time count as one. It runs no check on them: a file has its final
 * name only after `integrity_check` returned ok. Other files stay. Returns the plain files
 * that stay.
 */
function prune(dir: string): string[] {
  const byTime = new Map<string, string[]>();
  for (const n of readdirSync(dir)) {
    const m = BACKUP_NAME.exec(n);
    if (m?.[1] !== undefined) byTime.set(m[1], [...(byTime.get(m[1]) ?? []), n]);
  }
  const times = [...byTime.keys()].sort().reverse();
  const plain: string[] = [];
  times.forEach((t, i) => {
    for (const name of byTime.get(t) ?? []) {
      if (i >= BACKUPS_KEPT) rmSync(join(dir, name), { force: true });
      else if (!name.endsWith(".gz")) plain.push(join(dir, name));
    }
  });
  return plain;
}

/** True when `quick_check` returns `ok`. A damaged file can make it throw: that is a failure too. */
function quickCheckOk(store: Store): boolean {
  try {
    const rows = store.quickCheck();
    return rows.length === 1 && rows[0] === "ok";
  } catch {
    return false;
  }
}

/**
 * The backup step: `quick_check` of the store, then a backup of it that is checked with
 * `integrity_check` and kept only when that returns `ok`. At most one run in 6 hours, whatever
 * the version. A store that fails
 * `quick_check` is not backed up, so the kept backups are the last good ones.
 */
export function dbSafetyDaily(deps: DbSafetyDeps): DbSafetyResult {
  const { store, backupDir, now, version } = deps;
  const last = store.newestEventOfKind(RAN_EVENT);
  if (last !== null && now - last.at < INTERVAL_MS) return "skipped";
  // Under the disk floor no write is safe: the step waits, and records nothing.
  if (store.belowDiskFloor()) return "skipped";
  // The check only reads. A failed one is marked and told in one transaction, so it repeats
  // neither every pass nor, when the store cannot take the writes, silently.
  if (!quickCheckOk(store)) {
    store.atomicallyNow(() => {
      store.appendEvent(RAN_EVENT, { version });
      alarm(store, store.path, "quick_check");
    });
    return "failed";
  }
  // The run is recorded before the backup, so a step that throws is not repeated every pass.
  store.appendEvent(RAN_EVENT, { version });
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const file = join(backupDir, `devd-${stamp(now)}.db`);
  // The new backup gets a temporary name that `prune` never reads; it takes the final name only
  // after `integrity_check`, so a failed one never replaces a good file of the same name.
  const temp = `${file}${TEMP_SUFFIX}`;
  dropTemps(backupDir);
  try {
    store.backupTo(temp);
  } catch {
    rmSync(temp, { force: true });
    alarm(store, file, "backup");
    return "failed";
  }
  if (!integrityOk(temp)) {
    rmSync(temp, { force: true });
    alarm(store, file, "integrity_check");
    return "failed";
  }
  try {
    renameSync(temp, file);
  } catch {
    rmSync(temp, { force: true });
    alarm(store, file, "backup");
    return "failed";
  }
  // Each kept plain file gets one detached job: the new one, and any that an earlier job left.
  const compress = deps.compress ?? ((f: string) => backupCompress.run(f));
  for (const plain of prune(backupDir)) compress(plain);
  return "ok";
}
