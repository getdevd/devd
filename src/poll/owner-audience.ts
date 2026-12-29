import type { Config } from "../core/config.ts";

/** What a plain text says when the filter removes all of it. */
export const PLAIN_EMPTY = "The team needs your attention; the details are kept for the team.";

const COMMANDS = "devd|curl|wget|git|bun|npm|npx|gh|sudo|ssh|systemctl|tmux|docker|bash";

/** Words that follow a command and are not plain words: flags, ids, paths, numbers, quoted text. */
const ARGUMENT = `(?:--?[\\w-]+|\\S*[/=:.<>\\d]\\S*|"[^"]*"|'[^']*')`;

/**
 * Pane text: a line with a terminal escape, a glyph or box character of a session pane, a
 * shell prompt, a quoted or indented capture, or a stack frame.
 */
const PANE_LINES: readonly RegExp[] = [
  new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`),
  /^\s*[❯●⏺✻✳⎿⏵⏸│┃╭╰├└┌─]/u,
  /^\s*\S+@\S+:\S*[$#]/,
  /^\s*>\s/,
  /^(?: {4,}|\t)\S/,
  /^\s*at\s+\S+\s+\(/,
];

/** Lines the filter drops whole, by class. */
const LINE_CLASSES: readonly RegExp[] = [
  ...PANE_LINES,
  // Escalation chain: forward history between the roles.
  /\b(?:TL|EM|engineer|owner)\b\s*(?:→|->|=>)\s*\b(?:TL|EM|engineer|owner)\b/i,
  /\b(?:forwarded|relayed|escalated)\b.*\b(?:TL|EM|engineer)\b/i,
  /\b(?:TL|EM|engineer)\s+ask\s+\d+/i,
  // Acceptance criteria: the header, a numbered criterion with its tag, a named criterion.
  /acceptance[- ]criteri/i,
  /^\s*(?:\d+\.\s*)?\\?\[[a-z-]+\\?\]/i,
  /\bcriterion\s+\d+\b/i,
  // Command line: a shell prompt or a known program at the start of the line.
  new RegExp(`^\\s*(?:[$>]\\s*)?(?:${COMMANDS})\\s+\\S`),
];

/** A line that labels a capture; the lines after it up to a blank line are the capture. */
const CAPTURE_LABEL =
  /^\s*(?:pane|terminal|session|capture|output|log)\b[^\n]{0,40}[:>]\s*(?:\S.*)?$/i;

/** Inline spans the filter removes, by class. */
const SPANS: readonly RegExp[] = [
  // A backtick span that holds a command, a path or a name; other spans lose only the ticks.
  new RegExp(`\`(?:(?:${COMMANDS})\\s[^\`]*|[^\`]*\\/[^\`]*)\``, "g"),
  // A curl or wget command: the program and the rest of its line.
  /\b(?:curl|wget)\s+[^\n]*/g,
  // A command in a sentence: the program, its subcommand and the arguments that follow.
  new RegExp(`\\b(?:${COMMANDS})\\s+[a-z][\\w-]*(?:\\s+${ARGUMENT})*`, "g"),
  // Branch and worktree names.
  /\bdevd\/[\w./-]+/g,
  /\b(?:feat|feature|fix|bugfix|hotfix|chore|release|gate|origin|upstream|refs)\/[\w./-]+/g,
  /\b(?:branch|worktree)s?\s+(?:named\s+|called\s+)?[\w.~@-]*[/_\d-][\w./~@-]*/gi,
  // Paths: rooted, or relative with a known first directory or a file extension.
  /(?<![\w:/.])(?:~|\.{1,2})?\/[\w.@+-]+(?:\/[\w.@+-]+)*\/?/g,
  /(?<![\w:/.])(?:\.devd|src|test|tests|lib|docs|scripts|roles|evals|node_modules)\/[\w.@+/-]*/g,
  /(?<![\w:/.])[\w.@+-]+(?:\/[\w.@+-]+)*\.(?:ts|tsx|js|json|md|sh|py|toml|ya?ml|lock|sql|db)\b/g,
  // Card ids.
  /\b[A-Z][A-Z0-9]*-\d+\b/g,
];

/**
 * Drops each fenced block. A fence marks quoted output, and devd cannot tell a capture of a session
 * pane from other quoted output, so the block goes whole: a decision for the owner is written
 * outside a fence.
 */
function withoutFences(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)\n?/g, "");
}

/** The lines left after the line classes and the labelled captures are dropped. */
function dropLines(lines: readonly string[]): string[] {
  const kept: string[] = [];
  let capture = false;
  for (const line of lines) {
    if (line.trim() === "") capture = false;
    else if (CAPTURE_LABEL.test(line)) capture = true;
    if (capture || LINE_CLASSES.some((re) => re.test(line))) continue;
    kept.push(line);
  }
  return kept;
}

/**
 * The text an owner who is not an engineer reads: card ids, criteria, branch and worktree names,
 * file paths, command lines, pane text and escalation chains are removed. Only a copy is
 * made; the caller keeps the full text.
 */
export function plainText(text: string): string {
  const lines = dropLines(withoutFences(text).split("\n"));
  let out = lines.join("\n");
  for (const re of SPANS) out = out.replace(re, "");
  out = out
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[ \t]+/g, " ")
    .replace(/ ([,.;:])/g, "$1")
    .replace(/\(\s*\)/g, "")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out === "" ? PLAIN_EMPTY : out;
}

/** The text as the configured audience reads it: unchanged unless `owner.audience` is `plain`. */
export function forAudience(config: Pick<Config, "owner">, text: string): string {
  return config.owner?.audience === "plain" ? plainText(text) : text;
}
