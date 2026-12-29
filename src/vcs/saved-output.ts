import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/clock.ts";
import { devdTemp } from "../core/devd-temp.ts";
import type { Logger } from "../core/log.ts";

/** How long the cleanup keeps a saved output: 7 days. */
const KEEP_S = 7 * 24 * 3600;

/**
 * Writes the captured output of a failed command to a new file that only this user can
 * read, and returns its path. The refusal keeps only the end of the output; a test failure
 * can be far above it. The file name holds `label` (the card id) and the time. Null when the file could not be written. A passed command must not call this.
 * `cleanup` keeps the file for 7 days, then removes it (scripts/disk-cleanup.sh).
 */
export function saveOutput(
  deps: { readonly clock: Clock; readonly env: Readonly<Record<string, string>> },
  label: string,
  out: { readonly stdout: string; readonly stderr: string },
): string | null {
  try {
    const dir = devdTemp("push-output", label, {
      env: deps.env,
      maxAgeS: KEEP_S,
      minAgeS: KEEP_S,
    });
    const path = join(dir, "output.txt");
    writeFileSync(path, `${out.stdout}\n--- stderr ---\n${out.stderr}`, { mode: 0o600 });
    return path;
  } catch {
    return null;
  }
}

/** The line that names the saved output file, or nothing. */
export function savedLine(path: string | null | undefined): string {
  return path === null || path === undefined ? "" : `\nall output: ${path}`;
}

/** A file that takes the output of a running command piece by piece. */
export type LiveOutput = {
  readonly path: string;
  readonly append: (stream: "stdout" | "stderr", text: string) => void;
  /** Starts a part of the file for one command, named by `title`. */
  readonly section: (title: string) => void;
};

/**
 * Makes the same kind of file as `saveOutput` (same folder, name pattern and mode 0600)
 * before the command starts, so a reader can see the output while it runs. A header line
 * marks each switch between stdout and stderr. Null, after one warning, when the file
 * cannot be made; a failed append is ignored. A log file never decides a gate result.
 */
export function openLiveOutput(
  deps: {
    readonly clock: Clock;
    readonly env: Readonly<Record<string, string>>;
    readonly logger: Logger;
  },
  label: string,
): LiveOutput | null {
  let path: string;
  try {
    const dir = devdTemp("push-output", label, {
      env: deps.env,
      maxAgeS: KEEP_S,
      minAgeS: KEEP_S,
    });
    path = join(dir, "output.txt");
    writeFileSync(path, "", { mode: 0o600 });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    deps.logger.log({
      kind: "message",
      level: "warn",
      text: `devd verify: could not make the live output file: ${why}`,
    });
    return null;
  }
  let last: string | null = null;
  let fresh = true;
  return {
    path,
    section(title) {
      last = null;
      try {
        appendFileSync(path, `${fresh ? "" : "\n"}=== ${title} ===\n`);
        fresh = false;
      } catch {
        // The gate result must not depend on the file.
      }
    },
    append(stream, text) {
      if (text === "") return;
      try {
        const head = last === stream ? "" : `--- ${stream} ---\n`;
        last = stream;
        appendFileSync(path, head + text);
      } catch {
        // The gate result must not depend on the file.
      }
    },
  };
}
