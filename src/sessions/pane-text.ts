const PLAIN_RULE = /^─{20,}$/;
// Claude Code puts the session name between the signs; the name says nothing about the box.
const RULE = /^─{20,}(?: .+ ─)?$/;
const SPINNER = /…\s*\(\d+[smh]/;
const SGR = new RegExp(`${String.fromCharCode(27)}\\[([0-9;:]*)m`, "g");
/** How many lines above a box's top rule may show the working spinner. */
const SPINNER_WINDOW = 6;

function plainLine(line: string): string {
  return line.replace(SGR, "").replaceAll(" ", " ").trimEnd();
}

function normalise(text: string): string[] {
  const lines = text.split("\n").map(plainLine);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Decorated captures with multiple prompt candidates are ambiguous; plain captures keep all rules. */
function ruleIndices(lines: readonly string[]): number[] {
  const rules = lines.flatMap((line, i) => (RULE.test(line.trim()) ? [i] : []));
  if (rules.every((i) => PLAIN_RULE.test((lines[i] ?? "").trim()))) return rules;
  const prompts = rules.filter((i) => (lines[i + 1] ?? "").trim().startsWith("❯"));
  return prompts.length > 1 ? [] : rules;
}

type BoxSearch = { readonly lines: string[]; readonly box: number; readonly dialogLine: number };

/** Finds the last `❯` line between two rules, and the last `Esc to cancel` line. */
function findBox(text: string): BoxSearch {
  const lines = normalise(text);
  const at = (i: number): string => (lines[i] ?? "").trim();
  const rules = ruleIndices(lines);
  const isRule = (i: number): boolean => rules.includes(i);
  let box = -1;
  let dialogLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (at(i).includes("Esc to cancel")) dialogLine = i;
    if (at(i).startsWith("❯") && isRule(i - 1) && PLAIN_RULE.test(at(i + 1))) box = i;
  }
  return { lines, box, dialogLine };
}

const isDialog = (s: BoxSearch): boolean => s.dialogLine >= 0 && s.box <= s.dialogLine;

const hasSpinner = (s: BoxSearch): boolean =>
  s.lines.slice(Math.max(0, s.box - 1 - SPINNER_WINDOW), s.box - 1).some((l) => SPINNER.test(l));

/** How many non-empty lines below the box's bottom rule may show the footer. */
const FOOTER_LINES = 3;
const BUSY_WORDS = "esc to interrupt";

/**
 * The line of the latest box's bottom rule: the last rule, when the rule before it is
 * followed by the mark. -1 when the pane's last two rules enclose no box.
 */
function bottomRule(s: BoxSearch): number {
  const rules = ruleIndices(s.lines);
  const top = rules[rules.length - 2];
  const last = rules[rules.length - 1];
  if (top === undefined || last === undefined || !PLAIN_RULE.test((s.lines[last] ?? "").trim()))
    return -1;
  return (s.lines[top + 1] ?? "").trim().startsWith("❯") ? last : -1;
}

/** Whether the footer under the box says a turn is running. */
const isBusy = (s: BoxSearch): boolean => {
  const rule = bottomRule(s);
  if (rule < 0) return false;
  const footer = s.lines
    .slice(rule + 1)
    .filter((l) => l.trim() !== "")
    .slice(0, FOOTER_LINES);
  return footer.some((l) => l.toLowerCase().includes(BUSY_WORDS));
};

/**
 * Whether the pane shows a turn in progress: `esc to interrupt` in the first 3 non-empty
 * lines below the box. Works on plain or styled text.
 */
export function paneBusy(text: string): boolean {
  return isBusy(findBox(text));
}

/** Whether a pane shows an empty prompt, a dialog, or something else. */
export function paneState(text: string): "prompt" | "dialog" | "other" {
  const s = findBox(text);
  if (isDialog(s)) return "dialog";
  if (s.box < 0 || (s.lines[s.box] ?? "").trim() !== "❯") return "other";
  return hasSpinner(s) || isBusy(s) ? "other" : "prompt";
}

/** The dim state after the plain SGR parameter `n`: 0 and 22 turn it off, 2 turns it on. */
const dimAfter = (on: boolean, n: number): boolean => {
  if (n === 0 || n === 22) return false;
  return n === 2 ? true : on;
};

/** How many parameters a `38` or `48` takes after its mode: `5;n` or `2;r;g;b`. */
const colourParams = (mode: string | undefined): number => {
  if (mode === "5") return 2;
  return mode === "2" ? 4 : 0;
};

/** The dim state after one SGR code, left to right over its parameters. */
function applySgr(dim: boolean, list: string): boolean {
  if (list === "") return false;
  const params = list.split(";");
  let on = dim;
  for (let i = 0; i < params.length; i++) {
    const p = params[i] ?? "";
    // A colon-joined group is one parameter: only its first number counts.
    const n = Number(p.split(":")[0] || "0");
    if (!p.includes(":") && (n === 38 || n === 48)) i += colourParams(params[i + 1]);
    else on = dimAfter(on, n);
  }
  return on;
}

/** The visible characters of a styled line, each with whether dim is on for it. */
function styledChars(line: string): { ch: string; dim: boolean }[] {
  const out: { ch: string; dim: boolean }[] = [];
  let dim = false;
  let at = 0;
  for (const m of line.matchAll(SGR)) {
    for (const ch of line.slice(at, m.index)) out.push({ ch, dim });
    dim = applySgr(dim, m[1] ?? "");
    at = (m.index ?? 0) + m[0].length;
  }
  for (const ch of line.slice(at)) out.push({ ch, dim });
  return out;
}

const isSpace = (ch: string): boolean => ch === " " || ch === " ";

export type PromptInput =
  | { readonly kind: "empty" }
  | { readonly kind: "suggestion" }
  | { readonly kind: "typed" }
  | { readonly kind: "none" };

/**
 * What the prompt box holds in a pane captured with styles: nothing, a dim suggestion (every
 * visible character after the mark, on every line between the last two rules, is dim), or
 * typed text. `none` when the last two rules enclose no box, or a dialog or the spinner shows.
 */
export function promptInput(styled: string): PromptInput {
  return promptInputOf(styled, false);
}

/** True when the box holds typed text, even while a turn runs; a dialog still gives false. */
export function paneHoldsDraft(styled: string): boolean {
  return promptInputOf(styled, true).kind === "typed";
}

function promptInputOf(styled: string, whileBusy: boolean): PromptInput {
  const found = findBox(styled);
  const rules = ruleIndices(found.lines);
  const top = rules[rules.length - 2];
  const bottom = rules[rules.length - 1];
  if (
    top === undefined ||
    bottom === undefined ||
    !PLAIN_RULE.test((found.lines[bottom] ?? "").trim())
  )
    return { kind: "none" };
  const s = { ...found, box: top + 1 };
  if (!(s.lines[top + 1] ?? "").trim().startsWith("❯")) return { kind: "none" };
  if (isDialog(s) || (!whileBusy && (hasSpinner(s) || isBusy(s)))) return { kind: "none" };
  const body = styled.split("\n").slice(top + 1, bottom);
  const visible = (l: string, n: number) => {
    const line = styledChars(l);
    return (n === 0 ? line.slice(line.findIndex((c) => c.ch === "❯") + 1) : line).filter(
      (c) => !isSpace(c.ch),
    );
  };
  const rest = body.flatMap(visible);
  if (rest.length === 0) return { kind: "empty" };
  return rest.every((c) => c.dim) ? { kind: "suggestion" } : { kind: "typed" };
}

const collapse = (t: string): string => t.replace(/\s+/g, " ").trim();
/** How much of the text `boxHolds` looks for. */
const MATCH_CHARS = 30;

/**
 * Whether the non-dim text between the last two rules holds the start of `text`. A dim
 * suggestion never counts, even when it equals the text.
 */
export function boxHolds(styled: string, text: string): boolean {
  const kept = boxKept(styled);
  const needle = collapse(text).slice(0, MATCH_CHARS);
  return kept !== null && needle !== "" && kept.includes(needle);
}

/** The collapsed non-dim text between the last two rules, or null when fewer than two rules show. */
function boxKept(styled: string, markEverywhere = true): string | null {
  const raw = styled.split("\n");
  const rules = ruleIndices(raw.map(plainLine));
  if (
    rules.length < 2 ||
    !PLAIN_RULE.test(plainLine(raw[rules[rules.length - 1] ?? 0] ?? "").trim())
  )
    return null;
  const from = rules[rules.length - 2] ?? 0;
  const to = rules[rules.length - 1] ?? 0;
  const kept = raw.slice(from + 1, to).map((l, n) =>
    styledChars(l)
      .filter((c) => isSpace(c.ch) || !c.dim)
      .map((c) => c.ch)
      .join("")
      .replace(markEverywhere || n === 0 ? /^\s*❯/ : /^$/, ""),
  );
  return collapse(kept.join(" "));
}

/**
 * The pane as plain text: styles removed, and the dim suggestion in the prompt box left out,
 * so a suggestion never reads as text a person typed.
 */
export function plainPane(styled: string): string {
  const raw = styled.split("\n");
  const rules = ruleIndices(raw.map(plainLine));
  const top = rules[rules.length - 2];
  const bottom = rules[rules.length - 1];
  const hasBox =
    top !== undefined &&
    bottom !== undefined &&
    PLAIN_RULE.test(plainLine(raw[bottom] ?? "").trim()) &&
    plainLine(raw[top + 1] ?? "")
      .trim()
      .startsWith("❯");
  return raw
    .map((l, i) =>
      hasBox && i > top && i < bottom
        ? styledChars(l)
            .filter((c) => !c.dim)
            .map((c) => c.ch)
            .join("")
            .replaceAll("\u00a0", " ")
            .trimEnd()
        : plainLine(l),
    )
    .join("\n");
}

/** The text in the box, whole: no dim suggestion, no mark, spaces collapsed. Null with no box. */
export function boxText(styled: string): string | null {
  return boxSeen(styled) ? boxKept(styled, false) : null;
}

/**
 * Whether the capture shows the prompt box: two rules with the input starting at the mark
 * between them, and no `Esc to cancel` line at or below the mark.
 */
export function boxSeen(styled: string): boolean {
  const { lines, dialogLine } = findBox(styled);
  const rules = ruleIndices(lines);
  const top = rules[rules.length - 2];
  const bottom = rules[rules.length - 1];
  if (
    top === undefined ||
    bottom === undefined ||
    !PLAIN_RULE.test((lines[bottom] ?? "").trim()) ||
    !(lines[top + 1] ?? "").trim().startsWith("❯")
  )
    return false;
  return dialogLine <= top;
}

/** How many non-empty lines at the end of a pane `usageLimited` reads. */
const USAGE_WINDOW = 15;

/** Whether one of the last 15 non-empty lines of the pane matches a pattern, case-insensitive. */
export function usageLimited(text: string, patterns: readonly string[]): boolean {
  const lines = normalise(text)
    .filter((l) => l.trim() !== "")
    .slice(-USAGE_WINDOW);
  return patterns.some((p) => {
    const re = new RegExp(p, "i");
    return lines.some((l) => re.test(l));
  });
}

/**
 * The draft in the box as typed, not normalised: the non-dim text between the last two rules,
 * lines joined by a newline, the mark and the one space after it removed, the two-space indent
 * of later lines removed, trailing padding cut. Repeated spaces stay. Null with fewer than two rules.
 */
export function boxDraft(styled: string): string | null {
  const raw = styled.split("\n");
  const rules = ruleIndices(raw.map(plainLine));
  const from = rules[rules.length - 2];
  const to = rules[rules.length - 1];
  if (from === undefined || to === undefined || !PLAIN_RULE.test(plainLine(raw[to] ?? "").trim()))
    return null;
  const lines = raw.slice(from + 1, to).map((l, n) => {
    const text = styledChars(l)
      .filter((c) => !c.dim)
      .map((c) => c.ch)
      .join("")
      .replaceAll("\u00a0", " ")
      .trimEnd();
    return n === 0 ? text.replace(/^\s*❯ ?/, "") : text.replace(/^ {1,2}/, "");
  });
  return lines.join("\n").replace(/\n+$/, "");
}

/** Converts the Codex composer into the same prompt representation used by the typing checks. */
export function paneForTyping(styled: string, runtime: string): string {
  if (runtime !== "codex") return styled;
  const lines = styled.split("\n");
  const visible = lines.map(plainLine);
  const footer = visible.findLastIndex((line) => /^ {2}[^›]+ · (?:~\/|\/)/.test(line));
  if (footer < 1) return "";
  // A long task title wraps the footer onto indented lines of plain words; they are the
  // footer's own text, not a dialog. A dialog line is not indented, or starts a command.
  let after = footer + 1;
  while (/^ {2}[^\s/›←⚠]/.test(visible[after] ?? "")) after++;
  if (visible.slice(after).some(unexpectedCodexFooter)) return "";
  let composer = footer - 1;
  while (composer >= 0 && visible[composer]?.trim() === "") composer--;
  const input = lines[composer] ?? "";
  // The composer has a bold prompt mark followed by a reset. Submitted prompts use a
  // coloured background and retain it through the mark.
  if (!input.startsWith("\x1b[1m›\x1b[0m")) return "";
  const busy = visible
    .slice(Math.max(0, composer - SPINNER_WINDOW), composer)
    .some((line) => line.toLowerCase().includes(BUSY_WORDS));
  const rule = "─".repeat(20);
  return [rule, input.replace("›", "❯"), rule, ...(busy ? [BUSY_WORDS] : [])].join("\n");
}

function unexpectedCodexFooter(line: string): boolean {
  const text = line.trim();
  return text !== "" && !text.startsWith("← for agents") && !/^⚠ .+f2 to view$/.test(text);
}
