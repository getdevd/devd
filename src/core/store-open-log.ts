import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Clock } from "./clock.ts";
import { JsonlFileLogger, type Logger } from "./log.ts";

type FileId = { readonly dev: number; readonly ino: number } | null;

function fileId(path: string): FileId {
  try {
    const s = statSync(path);
    return { dev: s.dev, ino: s.ino };
  } catch {
    return null;
  }
}

/**
 * Logs one open of the store file: the process id, the flags, and the device and inode of the
 * file, of `-wal` and of `-shm`. A reader of the log can then see whether two connections that
 * overlap in time shared one WAL index. A failed log write never fails the open.
 */
export function logStoreOpen(
  path: string,
  mode: "write" | "read-only",
  flags: readonly string[],
  clock: Clock,
  logger?: Logger,
): void {
  if (path === ":memory:") return;
  try {
    const sink = logger ?? new JsonlFileLogger(join(dirname(path), "devd.log"), clock);
    sink.log({
      kind: "store_open",
      pid: process.pid,
      path,
      mode,
      flags: [...flags],
      files: {
        db: fileId(path),
        wal: fileId(`${path}-wal`),
        shm: fileId(`${path}-shm`),
      },
    });
  } catch {
    // The log is evidence, not a part of the open.
  }
}
