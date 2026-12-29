import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const Record = z.object({ pid: z.number().int().positive() });

/**
 * Whether `devd inbox --wait` runs for the session: its lock file holds the record of a
 * live process. A wait clears the record when it ends, and the kernel drops its lock when
 * it dies, so an empty file or a dead pid means no wait.
 */
export function waitRunning(waitsDir: string, session: string): boolean {
  try {
    const text = readFileSync(join(waitsDir, `${encodeURIComponent(session)}.lock`), "utf8");
    const record = Record.safeParse(JSON.parse(text));
    if (!record.success) return false;
    process.kill(record.data.pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
}
