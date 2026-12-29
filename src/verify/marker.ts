import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/** Whether a process runs. EPERM means it exists but belongs to another user. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return z.object({ code: z.literal("EPERM") }).safeParse(e).success;
  }
}

const Marker = z.object({ pid: z.number().int().positive() });

/** The file that says a `devd verify` of `card` runs. A card id is not a safe file name as is. */
export function markerPath(lockDir: string, card: string): string {
  return join(lockDir, "verify-running", `${encodeURIComponent(card)}.json`);
}

export function writeMarker(lockDir: string, card: string, pid: number, at: number): void {
  mkdirSync(join(lockDir, "verify-running"), { recursive: true });
  writeFileSync(markerPath(lockDir, card), JSON.stringify({ pid, started_at: at }));
}

/** Removes the marker; may throw. */
export function removeMarker(lockDir: string, card: string): void {
  rmSync(markerPath(lockDir, card), { force: true });
}

/** True when the marker file parses and its process is alive. */
export function markerLive(
  lockDir: string,
  card: string,
  isAlive: (pid: number) => boolean = processAlive,
): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(markerPath(lockDir, card), "utf8"));
  } catch {
    return false;
  }
  const marker = Marker.safeParse(raw);
  return marker.success && isAlive(marker.data.pid);
}
