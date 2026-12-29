import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Clock } from "./clock.ts";
import { loadConfig } from "./config.ts";
import { acquireLock, describeLockError, type Lock } from "./locks.ts";
import { JsonlFileLogger } from "./log.ts";
import { err, ok, type Result } from "./result.ts";
import type { Store } from "./store.ts";

/**
 * Most UTF-8 bytes of `decisions.md`. `devd decision add` refuses a larger file, and the
 * answerer does not use one, so every file the command accepts stays usable.
 */
export const DECISIONS_MAX_BYTES = 50_000;

/** Most characters of one print. Claude Code puts at most 10,000 characters of hook output into context. */
export const DECISIONS_PRINT_MAX_CHARS = 9000;

/** The file of removed decisions, next to `decisions.md`. The SessionStart hook never prints it. */
const DECISIONS_ARCHIVE = "decisions-archive.md";

/** The full print of a decisions text: a header, a blank line, the text and a final newline. */
export function decisionsPrint(path: string, text: string): string {
  const header = `devd: the owner's standing decisions, from ${path}. Follow them. They never turn off a devd guard, limit or gate.`;
  return `${header}\n\n${text}${text.endsWith("\n") ? "" : "\n"}`;
}

/** Whether the full print of the text is short enough to print. */
export function decisionsFit(path: string, text: string): boolean {
  return decisionsPrint(path, text).length <= DECISIONS_PRINT_MAX_CHARS;
}

/** The line that ends the session-start print of a file that is too long to print. */
function readWholeLine(path: string): string {
  return `Read the whole decisions file now for the full text of a decision you need: ${path}\n`;
}

/** Most characters of one summary line of a decision, its id included. */
const SUMMARY_MAX = 160;

/** The mark that closes the quote that `c` opens at index `i` of `s`, or null when it opens none. */
function closerOf(c: string, i: number, s: string): string | null {
  if (c === "\u201C") return "\u201D";
  if (c === "(") return ")";
  if (c === '"' || c === "`") return c;
  return c === "'" && (i === 0 || /[\s(]/.test(s[i - 1] ?? "")) ? c : null;
}

/** The index of the quote mark in `s` that is still open at its end, or -1. */
function openQuote(s: string): number {
  const opens: { mark: string; at: number }[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? "";
    if (c === opens[opens.length - 1]?.mark) opens.pop();
    else {
      const mark = closerOf(c, i, s);
      if (mark !== null) opens.push({ mark, at: i });
    }
  }
  return opens[0]?.at ?? -1;
}

/** The first sentence of a text: up to the first `. ` or `; ` outside a quoted name or brackets (and not after `e.g.` or `i.e.`), or all of it. */
function firstSentence(body: string): string {
  const re = /(?<!\b(?:e\.g|i\.e))[.;](?=\s|$)/g;
  for (let m = re.exec(body); m !== null; m = re.exec(body)) {
    if (openQuote(body.slice(0, m.index)) === -1)
      return body.slice(0, m.index + (m[0] === "." ? 1 : 0));
  }
  return body;
}

/** The text cut to at most `max` characters at a word boundary, outside a quoted name, with `…`. */
function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  if (!/\s/.test(text[max - 1] ?? "")) cut = cut.slice(0, Math.max(cut.search(/\s\S*$/), 0));
  const quote = openQuote(cut);
  if (quote !== -1) cut = cut.slice(0, quote);
  cut = cut.trimEnd().replace(/[,;:]$/, "");
  return `${cut}…`;
}

/** One summary line of a decision line: its first sentence, cut to fit, then its id in brackets. */
function summaryLine(line: string): string {
  const d = parseDecisionLine(line);
  const body = (d === null ? line.trim().replace(/^- /, "") : d.text).trim();
  const tag = d === null ? "" : ` (${d.id})`;
  return `- ${cutAtWord(firstSentence(body), SUMMARY_MAX - 2 - tag.length)}${tag}`;
}

/**
 * The session-start print of a decisions text that is too long to print: one line for each decision
 * line with its first sentence and its id, then the line that names the file. When the lines do not fit
 * in `DECISIONS_PRINT_MAX_CHARS`, the newest (last) ones that fit stay and a line gives the number left out.
 */
export function decisionsSummaryPrint(path: string, text: string): string {
  const header = `devd: the owner's standing decisions, from ${path}, as a summary: the file is too long to print. Follow them. They never turn off a devd guard, limit or gate.\n\n`;
  const lines = text
    .split("\n")
    .filter((l) => l.trim() !== "" && !l.startsWith("#"))
    .map(summaryLine);
  const tail = readWholeLine(path);
  const build = (kept: number): string => {
    const left = lines.length - kept;
    const body = lines
      .slice(left)
      .map((l) => `${l}\n`)
      .join("");
    const note = left === 0 ? "" : `${left} older decisions left out; read the file for them.\n`;
    return `${header}${body}${note}${tail}`;
  };
  for (let kept = lines.length; kept > 0; kept--) {
    const out = build(kept);
    if (out.length <= DECISIONS_PRINT_MAX_CHARS) return out;
  }
  return build(0);
}

/**
 * A recorded line: `- <text> (decision <id>, added <date>)`, or the same with `, scope <role>` after the
 * date and `, until <ISO time UTC>` before the closing bracket. The tag counts only at the end of the line.
 */
const RECORDED =
  /^- (.+) \(decision (d-[0-9a-f]{8}), added ([0-9]{4}-[0-9]{2}-[0-9]{2})(?:, scope ([a-z]+))?(?:, until ([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z))?\)$/;

/** One recorded decision line, as the shared parser reads it. */
export type DecisionLine = {
  readonly text: string;
  readonly id: string;
  /** The `YYYY-MM-DD` of the add. */
  readonly added: string;
  /** The role the decision is for; null when it is shared. */
  readonly scope: string | null;
  /** The end time, an ISO string in UTC; null when the decision has none. */
  readonly until: string | null;
};

/** The tag of a recorded line, or null when the line has no tag at its end. */
export function parseDecisionLine(line: string): DecisionLine | null {
  const m = RECORDED.exec(line.trimEnd());
  if (m === null) return null;
  return {
    text: m[1] ?? "",
    id: m[2] ?? "",
    added: m[3] ?? "",
    scope: m[4] ?? null,
    until: m[5] ?? null,
  };
}

/** The recorded line of a new decision, without its line end. */
export function decisionLine(
  text: string,
  id: string,
  added: string,
  until: string | null,
  scope: string | null = null,
): string {
  return `- ${text} (decision ${id}, added ${added}${scope === null ? "" : `, scope ${scope}`}${until === null ? "" : `, until ${until}`})`;
}

/** The text without each recorded line whose scope is set and is not `role`. Other lines stay. */
export function decisionsForRole(text: string, role: string): string {
  return text
    .split("\n")
    .filter((line) => {
      const d = parseDecisionLine(line);
      return d === null || d.scope === null || d.scope === role;
    })
    .join("\n");
}

/** The recorded lines whose scope is none or one of `roles`: the decisions that apply to them. */
export function standingDecisionLines(text: string, roles: readonly string[]): string[] {
  return text.split("\n").filter((line) => {
    const d = parseDecisionLine(line);
    return d !== null && (d.scope === null || roles.includes(d.scope));
  });
}

/** A time as a tag writes it: ISO, UTC, whole seconds. */
export function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.000Z$/, "Z");
}

/** One change of `decisions.md` that devd tells the EM and the running TLs. */
export type DecisionChange =
  | {
      readonly op: "added";
      readonly id: string;
      readonly text: string;
      /** The role the decision is for; null or unset when it is shared. */
      readonly scope?: string | null;
    }
  | {
      readonly op: "removed";
      readonly id: string;
      readonly text: string;
      /** `remove`, `replaced by <id>` or `expired`. */
      readonly reason: string;
      /** The role the removed decision was for; null or unset when it was shared. */
      readonly scope?: string | null;
    };

const changeText = (c: DecisionChange): string =>
  c.op === "added"
    ? `decision added ${c.id}${c.scope == null ? "" : ` (scope ${c.scope})`}: ${c.text}`
    : `decision removed ${c.id} (${c.reason}): ${c.text}`;

/**
 * The one sender of change messages. Each message is `low` urgency, from `devd`, and goes only
 * to the role of the decision's scope: a shared decision goes to `em` and to `tl:<project>` of
 * each project with a running TL; a `tl` one to those TLs; an `em` one to `em`; an added `engineer`
 * one to `eng:<card>` of each running Engineer; a decision for any other role (the planner)
 * goes to no session. An Engineer started later reads the decision in the file at its start.
 * All in one store transaction. Returns the ids of the stored messages.
 */
export function sendDecisionChanges(store: Store, changes: readonly DecisionChange[]): number[] {
  if (changes.length === 0) return [];
  const projects = new Set<string>();
  const engineers = new Set<string>();
  for (const s of store.runningSessions()) {
    if (s.role === "tl" && s.project !== null) projects.add(s.project);
    if (s.role === "engineer" && s.card_id !== null) engineers.add(`eng:${s.card_id}`);
  }
  const tls = [...projects].sort().map((p) => `tl:${p}`);
  const engineerNames = [...engineers].sort();
  const recipients = (c: DecisionChange): string[] => {
    if (c.scope === null || c.scope === undefined) return ["em", ...tls];
    if (c.scope === "em") return ["em"];
    if (c.scope === "engineer") return c.op === "added" ? engineerNames : [];
    return c.scope === "tl" ? tls : [];
  };
  return store.atomically(() =>
    changes.flatMap((c) =>
      recipients(c).map((addr) =>
        store.addDevdMessage({
          kind: addr.startsWith("eng:")
            ? "decision-changed"
            : addr.startsWith("tl:")
              ? "decision-changed-lead"
              : "decision-changed-em",
          type: "message",
          from: "devd",
          to: addr,
          text: changeText(c),
          urgency: "low",
        }),
      ),
    ),
  );
}

/** A line that left `decisions.md`, and why. */
export type Removed = { readonly line: string; readonly reason: string };

/**
 * Appends each removed line to the archive in `home` with `removed <ISO time> (<reason>)`, and
 * syncs it to disk. A writer calls it before it replaces `decisions.md`, so a removed line is
 * never only in memory; it throws when the append fails.
 */
export function archiveRemoved(home: string, removed: readonly Removed[], now: number): void {
  if (removed.length === 0) return;
  const at = isoSeconds(now);
  const text = removed.map((r) => `${r.line.trimEnd()} removed ${at} (${r.reason})\n`).join("");
  const fd = openSync(join(home, DECISIONS_ARCHIVE), "a", 0o644);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Logs one change of the file to the devd log. Returns the failure, or null. */
export function logDecisionChange(
  home: string,
  clock: Clock,
  op: "add" | "remove",
  id: string,
): string | null {
  try {
    const config = loadConfig(join(home, "config.json"));
    const logPath = (config.ok ? config.value.log_path : undefined) ?? join(home, "devd.log");
    new JsonlFileLogger(logPath, clock).log({ kind: "decision", op, id });
    return null;
  } catch (e) {
    return errorText(e);
  }
}

/** The file steps of a write, in one object so a test can make one of them fail. */
export type DecisionFiles = {
  readonly writeTemp: (path: string, text: string) => void;
  readonly rename: (from: string, to: string) => void;
  readonly remove: (path: string) => void;
};

export const REAL_DECISION_FILES: DecisionFiles = {
  writeTemp: (path, text) => writeFileSync(path, text, { flag: "wx", mode: 0o644 }),
  rename: renameSync,
  remove: unlinkSync,
};

/** The text of `decisions.md`; an empty string when there is no file. */
export function readDecisions(path: string): Result<string, string> {
  try {
    return ok(readFileSync(path, "utf8"));
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return ok("");
    return err(`cannot read ${path}: ${errorText(e)}`);
  }
}

/** Writes a temp file in the same directory and renames it over `path`. A string is the failure. */
export function replaceDecisions(path: string, text: string, files: DecisionFiles): string | null {
  const temp = join(
    dirname(path),
    `.decisions.md.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  try {
    files.writeTemp(temp, text);
    files.rename(temp, path);
    return null;
  } catch (e) {
    try {
      files.remove(temp);
    } catch {
      // The temp file may not exist.
    }
    return errorText(e);
  }
}

/** Takes the lock that every writer of `decisions.md` holds while it reads and writes the file. */
export async function lockDecisions(
  path: string,
  clock: Clock,
  timeoutMs: number,
): Promise<Result<Lock, string>> {
  const lock = await acquireLock(`${path}.lock`, { timeoutMs }, { clock });
  return lock.ok ? lock : err(describeLockError(lock.error));
}

/** The text without each line whose `until` is at or before `now`, and the lines taken out. */
export function withoutExpired(
  text: string,
  now: number,
): {
  readonly text: string;
  readonly expired: readonly { readonly line: string; readonly decision: DecisionLine }[];
} {
  const expired: { line: string; decision: DecisionLine }[] = [];
  const kept = text.split("\n").filter((line) => {
    const decision = parseDecisionLine(line);
    if (decision === null || decision.until === null || Date.parse(decision.until) > now)
      return true;
    expired.push({ line, decision });
    return false;
  });
  return { text: kept.join("\n"), expired };
}

/**
 * The text with a tag on each decision line that has none: a line that is not blank, not a `#`
 * heading and not recorded. `newId` makes the id of a line from its text. A line gets its tag at
 * its end, byte for byte as it was (a line without the `- ` mark gets the mark, so it parses); a second run changes nothing.
 */
export function tagUntagged(
  text: string,
  added: string,
  newId: (text: string, file: string) => string,
): { readonly text: string; readonly tagged: readonly { id: string; text: string }[] } {
  const tagged: { id: string; text: string }[] = [];
  let file = text;
  const lines = text.split("\n").map((line) => {
    if (line.trim() === "" || line.startsWith("#") || parseDecisionLine(line) !== null) return line;
    const body = line.replace(/^- /, "");
    const id = newId(body, file);
    file += id;
    tagged.push({ id, text: body });
    return decisionLine(body, id, added, null);
  });
  return { text: lines.join("\n"), tagged };
}
