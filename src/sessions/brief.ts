import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "../core/result.ts";

/** A card text longer than this many UTF-16 characters goes to a file, not the start command. */
export const BRIEF_FILE_THRESHOLD = 8000;

/** The card text an Engineer reads: the title, then the description. */
export function fullCardText(card: string, title: string, description: string): string {
  const text = description.trim() === "" ? "(no description)" : description.trim();
  return `Card ${card}: ${title}\n\n${text}`;
}

/**
 * Writes a card text to `<home>/briefs/<card>.md` on this machine; the file's path.
 * The write goes through a temporary file, so a reader never sees half a text.
 */
export function writeBriefFile(card: string, full: string, home: string): Result<string, string> {
  const dir = join(home, "briefs");
  const path = join(dir, `${card}.md`);
  const temp = join(dir, `${card}.md.${process.pid}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(temp, full);
    renameSync(temp, path);
  } catch (e) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // The write error below is the one worth reporting.
    }
    return err(e instanceof Error ? e.message : String(e));
  }
  return ok(path);
}

/** The first-message text that names the brief file. */
export function briefMessage(card: string, path: string): string {
  return `Card ${card}. The full card text, title included, is long. Read it first, in full, from ${path}.`;
}
