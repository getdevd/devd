import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/clock.ts";

/** The file the M2 drill writes to switch the tick stage off. It holds an ISO time. */
function tickOffFile(home: string): string {
  return join(home, "drill", "tick-off-until");
}

/**
 * The ISO time the drill switch holds while it is later than now, else null. A missing file,
 * an unreadable one, text that is not a time and a time in the past all give null.
 */
export function tickOffUntil(home: string, clock: Clock): string | null {
  let text: string;
  try {
    text = readFileSync(tickOffFile(home), "utf8").trim();
  } catch {
    return null;
  }
  const at = Date.parse(text);
  return Number.isNaN(at) || at <= clock.now() ? null : text;
}
