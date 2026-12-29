import { basename } from "node:path";

/**
 * One shell word after quote removal. `vars` are the variables it expands without a
 * guard; `expands` is true when it holds any expansion; `opaque` is true when it holds
 * one whose value cannot be worked out from variable values (a command substitution, or
 * a `${…}` form other than a plain `${NAME}`). `risky` is true when it holds a
 * `${v:+…}` or `${v+…}` whose replacement is not a plain, unquoted, non-empty literal
 * (no quote, backslash, `$` or backtick), or a `${v:-}` or
 * `${v-}` with an empty default: what such a form expands to is not settled by v.
 */
type Word = {
  readonly text: string;
  readonly vars: readonly string[];
  readonly expands: boolean;
  /** An expansion outside double quotes: the shell splits its value into fields. */
  readonly splits: boolean;
  readonly opaque: boolean;
  readonly risky: boolean;
  readonly redirect?: boolean;
};
/** One simple command: its words, the program first. */
export type Segment = readonly Word[];

/**
 * A here-document. `body` is filled in when the lexer reaches the line after the command.
 * A quoted or backslashed delimiter makes the body literal text; otherwise the shell
 * expands it, so its `$(…)` and backticks run (the lexer reports them as nested commands).
 */
type Heredoc = {
  readonly delimiter: string;
  readonly literal: boolean;
  /** `<<-`: leading tabs are removed from the body lines and the delimiter line. */
  readonly strip: boolean;
  body: string;
};

/**
 * What the lexer finds, in order: a simple command with the command substitutions in its
 * words (they run before it), or a `( … )` subshell.
 */
type Item =
  | {
      readonly kind: "command";
      readonly words: Segment;
      readonly nested: readonly string[];
      readonly heredocs: readonly Heredoc[];
    }
  | { readonly kind: "subshell"; readonly text: string };

/** The only expansion that is safe when the variable is unset: `${v:?}` stops the command. */
const GUARDED_EXPANSION = /^[A-Za-z_]\w*:?\?/;
const NAME = /^[A-Za-z_]\w*/;
const PLAIN_NAME = /^[A-Za-z_]\w*$/;
/** A `${…}` body: the name, the operator, and the word after it. */
const BRACED = /^[#!]?([A-Za-z_]\w*)(:?[-+=?])?([\s\S]*)$/;

/** The end of a `$(...)` that starts at `open` (the `(`), skipping quoted text. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const end = text.indexOf(c, i + 1);
      if (end < 0) return text.length;
      i = end;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return text.length;
}

/** The index of `char` at or after `from`, or the end of the text. */
function indexOrEnd(text: string, char: string, from: number): number {
  const at = text.indexOf(char, from);
  return at < 0 ? text.length : at;
}

/**
 * Splits a shell command into simple commands (segments) of words. It is not a full
 * shell parser: it knows quotes, escapes, separators, comments, `$(...)` and backticks
 * (whose text becomes nested commands), and records which variables each word expands.
 * Each step returns the index of the last character it read.
 */
class Lexer {
  readonly items: Item[] = [];
  readonly #text: string;
  #words: Word[] = [];
  #nested: string[] = [];
  #word = "";
  #vars: string[] = [];
  #expands = false;
  #splits = false;
  #quoted = false;
  #opaque = false;
  #risky = false;
  #inWord = false;
  #redirect = false;
  #nextRedirect = false;
  /** The here-documents of the command being read, and those whose body is still to come. */
  #heredocs: Heredoc[] = [];
  #pending: Heredoc[] = [];

  constructor(text: string) {
    this.#text = text;
    for (let i = 0; i < text.length; i = this.#step(i) + 1);
    this.#endSegment();
  }

  #append(text: string): void {
    if (!this.#inWord) {
      this.#redirect = this.#nextRedirect;
      this.#nextRedirect = false;
    }
    this.#word += text;
    this.#inWord = true;
  }

  #expansion(opaque: boolean): void {
    this.#append("");
    this.#expands = true;
    if (!this.#quoted) this.#splits = true;
    if (opaque) this.#opaque = true;
  }

  #endWord(): void {
    if (this.#inWord)
      this.#words.push({
        text: this.#word,
        vars: this.#vars,
        expands: this.#expands,
        splits: this.#splits,
        opaque: this.#opaque,
        risky: this.#risky,
        ...(this.#redirect ? { redirect: true } : {}),
      });
    this.#word = "";
    this.#vars = [];
    this.#expands = false;
    this.#splits = false;
    this.#opaque = false;
    this.#risky = false;
    this.#inWord = false;
  }

  #endSegment(): void {
    this.#endWord();
    if (this.#words.length > 0 || this.#nested.length > 0 || this.#heredocs.length > 0)
      this.items.push({
        kind: "command",
        words: this.#words,
        nested: this.#nested,
        heredocs: this.#heredocs,
      });
    this.#words = [];
    this.#nested = [];
    this.#heredocs = [];
  }

  /** `<<` or `<<-` at `i`: reads the delimiter; the body is read at the next newline. */
  #heredoc(i: number): number {
    this.#endWord();
    let at = i + 2;
    const strip = this.#text[at] === "-";
    if (strip) at++;
    while (" \t".includes(this.#text[at] ?? "x")) at++;
    let delimiter = "";
    let literal = false;
    for (; at < this.#text.length; at++) {
      const c = this.#text[at] ?? "";
      if (c === "'" || c === '"') {
        literal = true;
        const end = indexOrEnd(this.#text, c, at + 1);
        delimiter += this.#text.slice(at + 1, end);
        at = end;
      } else if (c === "\\") {
        literal = true;
        delimiter += this.#text[++at] ?? "";
      } else if (" \t\n;&|()<>".includes(c)) break;
      else delimiter += c;
    }
    const heredoc: Heredoc = { delimiter, literal, strip, body: "" };
    this.#heredocs.push(heredoc);
    this.#pending.push(heredoc);
    return at - 1;
  }

  /** Reads the bodies of the pending here-documents, from `from`; returns the last index read. */
  #bodies(from: number): number {
    let pos = from;
    for (const heredoc of this.#pending) {
      const lines: string[] = [];
      while (pos < this.#text.length) {
        const end = indexOrEnd(this.#text, "\n", pos);
        const line = this.#text.slice(pos, end);
        pos = end + 1;
        if ((heredoc.strip ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) break;
        lines.push(line);
      }
      heredoc.body = lines.join("\n");
      if (!heredoc.literal) this.#expandedBody(heredoc.body);
    }
    this.#pending = [];
    return Math.min(pos, this.#text.length) - 1;
  }

  /** The commands an unquoted here-document body runs: its `$(…)` and backticks. */
  #expandedBody(body: string): void {
    const nested: string[] = [];
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (c === "\\") i++;
      else if (c === "$" && body[i + 1] === "(") {
        const end = closingParen(body, i + 1);
        nested.push(body.slice(i + 2, end));
        i = end;
      } else if (c === "`") {
        const end = indexOrEnd(body, "`", i + 1);
        nested.push(body.slice(i + 1, end));
        i = end;
      }
    }
    if (nested.length > 0) this.items.push({ kind: "command", words: [], nested, heredocs: [] });
  }

  /** `( … )` at the start of a command: a subshell. */
  #subshell(i: number): number {
    const end = closingParen(this.#text, i);
    this.#endSegment();
    this.items.push({ kind: "subshell", text: this.#text.slice(i + 1, end) });
    return end;
  }

  #step(i: number): number {
    const c = this.#text[i] ?? "";
    switch (c) {
      case "'":
        return this.#single(i);
      case '"':
        return this.#double(i);
      case "\\":
        if (this.#text[i + 1] !== "\n") this.#append(this.#text[i + 1] ?? "");
        return i + 1;
      case "$":
        return this.#dollar(i);
      case "`":
        return this.#backtick(i);
      default:
        break;
    }
    if (c === "#" && !this.#inWord) return indexOrEnd(this.#text, "\n", i) - 1;
    if (c === "(" && !this.#inWord && this.#words.length === 0) return this.#subshell(i);
    if (c === "<" && this.#text[i + 1] === "<" && this.#text[i + 2] !== "<")
      return this.#heredoc(i);
    if ("<>".includes(c)) return this.#redirection(i);
    if (" \t".includes(c)) this.#endWord();
    else if ("\n;&|(){}".includes(c)) return this.#separator(c, i);
    else this.#append(c);
    return i;
  }

  /** Keep redirect targets distinct from a shell's script operand. */
  #redirection(i: number): number {
    if (this.#inWord && /^\d+$/.test(this.#word)) this.#redirect = true;
    this.#endWord();
    this.#nextRedirect = true;
    return ["<", ">", "&"].includes(this.#text[i + 1] ?? "") ? i + 1 : i;
  }

  /** A character that ends the command. After a newline come the pending here-document bodies. */
  #separator(c: string, i: number): number {
    this.#endSegment();
    return c === "\n" && this.#pending.length > 0 ? this.#bodies(i + 1) : i;
  }

  #single(i: number): number {
    const end = indexOrEnd(this.#text, "'", i + 1);
    this.#append(this.#text.slice(i + 1, end));
    return end;
  }

  #double(start: number): number {
    this.#append("");
    this.#quoted = true;
    let i = start + 1;
    for (; i < this.#text.length && this.#text[i] !== '"'; i++) {
      const c = this.#text[i] ?? "";
      if (c === "\\" && i + 1 < this.#text.length) this.#append(this.#text[++i] ?? "");
      else if (c === "$") i = this.#dollar(i);
      else if (c === "`") i = this.#backtick(i);
      else this.#append(c);
    }
    this.#quoted = false;
    return i;
  }

  #backtick(i: number): number {
    const end = indexOrEnd(this.#text, "`", i + 1);
    this.#nested.push(this.#text.slice(i + 1, end));
    this.#expansion(true);
    return end;
  }

  #dollar(i: number): number {
    const next = this.#text[i + 1];
    if (next === "(") {
      const end = closingParen(this.#text, i + 1);
      this.#nested.push(this.#text.slice(i + 2, end));
      this.#expansion(true);
      return end;
    }
    if (next === "{") return this.#braced(i);
    const name = NAME.exec(this.#text.slice(i + 1))?.[0];
    if (name === undefined) {
      this.#append("$");
      return i;
    }
    this.#vars.push(name);
    this.#expansion(false);
    this.#append(`$${name}`);
    return i + name.length;
  }

  /** `${…}`: the variable counts unless the expansion is `${v:?}`. */
  #braced(i: number): number {
    const end = indexOrEnd(this.#text, "}", i + 2);
    const body = this.#text.slice(i + 2, end);
    const name = NAME.exec(body.replace(/^[#!]/, ""))?.[0];
    if (name !== undefined && !GUARDED_EXPANSION.test(body)) this.#vars.push(name);
    if (riskyExpansion(body)) this.#risky = true;
    this.#expansion(!PLAIN_NAME.test(body));
    this.#append(`\${${body}}`);
    return end;
  }
}

/** A plus-expansion, or a minus-expansion with an empty default, see `Word.risky`. */
function riskyExpansion(body: string): boolean {
  const [, , op, rest = ""] = BRACED.exec(body) ?? [];
  // Only a plain unquoted literal is known to be non-empty: the shell removes quotes and
  // backslashes, so `""` or `''` expands to nothing.
  if (op === ":+" || op === "+") return rest === "" || /["'\\$`]/.test(rest);
  return (op === ":-" || op === "-") && rest === "";
}

function tokenize(text: string): Item[] {
  return new Lexer(text).items;
}

const ASSIGNMENT = /^([A-Za-z_]\w*)=/;
const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "time"]);
/** Builtins whose `NAME=value` arguments set shell variables. */
const DECLARERS = new Set(["export", "local", "declare", "typeset", "readonly"]);
/** Programs that run the rest of their words as a command, with their options that take a value. */
const WRAPPERS = new Map<string, readonly string[]>([
  ["sudo", ["-u", "-g", "-h", "-p"]],
  ["doas", ["-u"]],
  ["env", ["-u", "-C", "-S"]],
  ["command", []],
  ["builtin", []],
  ["exec", ["-a"]],
  ["nohup", []],
  ["nice", ["-n"]],
  ["stdbuf", ["-i", "-o", "-e"]],
  ["timeout", ["-s", "-k"]],
  ["xargs", ["-I", "-n", "-P", "-d", "-L", "-s", "-a", "-E"]],
]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/** The index of the wrapped command's first word, after the wrapper's options. */
function wrappedStart(program: string, takesValue: readonly string[], words: Segment): number {
  let i = 1;
  while (i < words.length) {
    const w = words[i]?.text ?? "";
    if (takesValue.includes(w)) i += 2;
    else if (w.startsWith("-") || (program === "env" && ASSIGNMENT.test(w))) i++;
    else break;
  }
  // timeout's first plain word is the duration, not the command.
  return program === "timeout" ? i + 1 : i;
}

/** Drops leading assignments, shell keywords and wrapper programs: the real command is left. */
function unwrap(segment: Segment): Segment {
  let words = segment;
  for (;;) {
    const at = words.findIndex((w) => !ASSIGNMENT.test(w.text) && !KEYWORDS.has(w.text));
    words = at < 0 ? [] : words.slice(at);
    const program = basename(words[0]?.text ?? "");
    const takesValue = WRAPPERS.get(program);
    if (takesValue === undefined) return words;
    words = words.slice(wrappedStart(program, takesValue, words));
  }
}

/** The command text a shell (`sh -c …`) or `eval` runs, if the segment is one. */
function innerScript(words: Segment): string | null {
  const program = basename(words[0]?.text ?? "");
  if (program === "eval")
    return words
      .slice(1)
      .map((w) => w.text)
      .join(" ");
  if (!SHELLS.has(program)) return null;
  const flag = words.findIndex((w, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(w.text));
  return flag > 0 ? (words[flag + 1]?.text ?? null) : null;
}

/** A shell variable set to a literal value, or to a value that cannot be known (null). */
type Assignment = { readonly name: string; readonly value: string | null };

/** The assignment a `NAME=value` word makes; a value with any expansion is unknown. */
function assignmentOf(word: Word): Assignment[] {
  const name = ASSIGNMENT.exec(word.text)?.[1];
  if (name === undefined) return [];
  return [{ name, value: word.expands ? null : word.text.slice(name.length + 1) }];
}

/**
 * The shell variables a simple command sets for the commands after it: a command of
 * assignments only, `export X=…` and its kin, `for X in …` and `read X`. A prefix
 * assignment (`X=1 cmd`) is left out: it sets X only in that command's environment.
 */
function assignments(raw: Segment, words: Segment): Assignment[] {
  if (words.length === 0) return raw.flatMap(assignmentOf);
  const head = raw[0]?.text ?? "";
  if (DECLARERS.has(head)) return raw.slice(1).flatMap(assignmentOf);
  const name = raw[1]?.text;
  if (head === "for" && name !== undefined) {
    const items = raw.slice(raw.findIndex((w) => w.text === "in") + 1);
    const literal = items.length > 0 && items.every((w) => !w.expands && w.text !== "");
    return [{ name, value: literal ? (items[0]?.text ?? null) : null }];
  }
  if (head === "read")
    return raw
      .slice(1)
      .flatMap((w) => (w.text.startsWith("-") ? [] : [{ name: w.text, value: null }]));
  return [];
}

/**
 * The shell a command runs in. A command substitution or `( … )` subshell starts with a
 * copy of its parent's values at the point it runs (`copy`); a child shell (`sh -c`)
 * gets only exported values, which are not tracked, so the parent's values are unknown
 * there (`unknown`). `eval` runs in the calling shell.
 */
export type Scope = {
  readonly id: number;
  readonly parent: Scope | null;
  readonly inherit: "copy" | "unknown";
};

/** One simple command, unwrapped, with the variables it sets and the shell it runs in. */
export type SimpleCommand = {
  readonly words: Segment;
  readonly assigns: readonly Assignment[];
  readonly scope: Scope;
};

/** Unknown/stdin shell input stays conservative; a literal script must name an input file. */
const SCRIPT_READERS = new Set([...SHELLS, "eval", "source", "."]);

function shellMayRead(words: Segment, targets: Segment): boolean {
  const program = basename(words[0]?.text ?? "");
  if (!SCRIPT_READERS.has(program)) return false;
  if (words.some((word) => word.expands)) return true;
  if (program === "eval" || innerScript(words) !== null) return false;
  // Options can change the script source (for example -s or -o); keep those conservative.
  if (words.slice(1).some((word) => /^[-+]/.test(word.text))) return true;
  const file = words.slice(1).find((word) => !word.redirect);
  if (!file || /[*?[]/.test(file.text) || /^\/(dev|proc)\//.test(file.text)) return true;
  const name = basename(file.text).toLowerCase();
  return targets.some((target) => target.expands || target.text.toLowerCase().includes(name));
}

/**
 * Every simple command in `text`, in execution order, including those inside `$(...)`,
 * backticks, `( … )`, `sh -c` and `eval`. A command's substitutions come before it.
 */
export function simpleCommands(text: string): SimpleCommand[] {
  const all: SimpleCommand[] = [];
  let ids = 0;
  const child = (parent: Scope | null, inherit: Scope["inherit"]): Scope => ({
    id: ids++,
    parent,
    inherit,
  });
  const bodies: { body: string; targets: Segment }[] = [];
  const walk = (source: string, depth: number, scope: Scope): void => {
    if (depth > 8) return;
    for (const item of tokenize(source)) {
      if (item.kind === "subshell") walk(item.text, depth + 1, child(scope, "copy"));
      else command(item.words, item.nested, item.heredocs, depth, scope);
    }
  };
  const command = (
    raw: Segment,
    nested: readonly string[],
    heredocs: readonly Heredoc[],
    depth: number,
    scope: Scope,
  ) => {
    bodies.push(...heredocs.map((h) => ({ body: h.body, targets: raw })));
    for (const inner of nested) walk(inner, depth + 1, child(scope, "copy"));
    if (raw.length === 0) return;
    const words = unwrap(raw);
    all.push({ words, assigns: assignments(raw, words), scope });
    const inner = innerScript(words);
    if (inner === null) return;
    const evaluates = basename(words[0]?.text ?? "") === "eval";
    walk(inner, depth + 1, evaluates ? scope : child(scope, "unknown"));
  };
  walk(text, 0, child(null, "copy"));
  // A shell with a literal script source cannot read unrelated here-document data.
  // Keep conservative inspection for stdin/dynamic sources and files passed through other commands.
  const targets = all
    .filter((c) => !SCRIPT_READERS.has(basename(c.words[0]?.text ?? "")))
    .flatMap((c) => c.words);
  for (let i = 0; i < bodies.length; i++) {
    const input = bodies[i];
    if (input && all.some((c) => shellMayRead(c.words, [...input.targets, ...targets])))
      walk(input.body, 1, child(null, "unknown"));
  }
  return all;
}

/**
 * The text of a word whose only expansions are plain `$NAME` and `${NAME}`, with each
 * replaced by `lookup(NAME)`; null when a value is unknown or empty, or the word holds
 * an expansion no variable value settles.
 */
export function resolveWord(word: Word, lookup: (name: string) => string | null): string | null {
  if (!word.expands) return word.text;
  if (word.opaque) return null;
  let unknown = false;
  const text = word.text.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (_m, a, b) => {
    const value = lookup(String(a ?? b));
    if (value === null || value === "") unknown = true;
    return value ?? "";
  });
  return unknown ? null : text;
}
