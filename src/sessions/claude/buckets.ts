import type { SessionUsage } from "../../core/store.ts";
import {
  type Block,
  type CountedMessage,
  countedMessages,
  type TranscriptFile,
} from "./transcript.ts";

/** Every bucket a turn can land in, in print order. */
export const BUCKET_NAMES: readonly [
  "verify",
  "review",
  "ship",
  "pmv",
  "test-run",
  "git",
  "devd",
  "wait",
  "other",
  "file",
  "other-tool",
  "no-tool",
] = [
  "verify",
  "review",
  "ship",
  "pmv",
  "test-run",
  "git",
  "devd",
  "wait",
  "other",
  "file",
  "other-tool",
  "no-tool",
];

export type BucketName = (typeof BUCKET_NAMES)[number];

/** The tokens of the turns in one bucket: the turn's own usage, summed. */
type Bucket = {
  turns: number;
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
};

/** One program and first argument inside the `other` bucket. */
type OtherCommand = { readonly command: string; turns: number; tokens: number };

export type BucketReport = {
  readonly buckets: Record<BucketName, Bucket>;
  readonly other_commands: OtherCommand[];
};

const FILE_TOOLS = new Set([
  "Read",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "Grep",
  "Glob",
  "LS",
]);
const SKIPPED = new Set(["cd", "export", "set", "echo", "true"]);
const WAIT_PROGRAMS = new Set(["sleep", "until", "while", "for", "watch"]);
const CHECK_PROGRAMS = new Set(["tsc", "biome", "knip", "depcruise"]);
const CHECK_SCRIPTS = /^(?:\.\/)?scripts\/(?:test-run|lint)\.sh$/;
const BUN_SCRIPT = /^(?:test|test:.*|lint.*)$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KEY_MAX = 40;

/**
 * Splits a shell command into simple commands at newlines, `&&`, `||`, `;` and `|`, and
 * each simple command into words. Text inside quotes, backticks and `$(...)` is never
 * split; `$(...)` and backticks add no word text.
 */
function isSeparator(c: string, next: string): boolean {
  return c === "\n" || c === ";" || c === "|" || (c === "&" && next === "&");
}

class Splitter {
  readonly commands: string[][] = [];
  #words: string[] = [];
  #word: string | null = null;

  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  run(): string[][] {
    for (let i = 0; i < this.text.length; i++) i = this.#step(i);
    this.#endCommand();
    return this.commands;
  }

  #append(s: string): void {
    this.#word = (this.#word ?? "") + s;
  }

  #endWord(): void {
    if (this.#word !== null) this.#words.push(this.#word);
    this.#word = null;
  }

  #endCommand(): void {
    this.#endWord();
    if (this.#words.length > 0) this.commands.push(this.#words);
    this.#words = [];
  }

  /** Handles the character at `i`; returns the index of the last character it used. */
  #step(i: number): number {
    const c = this.text.charAt(i);
    const next = this.text.charAt(i + 1);
    if (c === "$" && next === "(") return this.#skipSubstitution(i + 2);
    if (c === "'" || c === '"' || c === "`") return this.#quoted(c, i);
    if (isSeparator(c, next)) {
      this.#endCommand();
      return (c === "|" || c === "&") && next === c ? i + 1 : i;
    }
    if (c === " " || c === "\t") this.#endWord();
    else if (c === "\\" && next !== "") {
      this.#append(next);
      return i + 1;
    } else this.#append(c);
    return i;
  }

  #skipSubstitution(from: number): number {
    let depth = 1;
    let i = from;
    for (; i < this.text.length && depth > 0; i++) {
      const c = this.text.charAt(i);
      if (c === "'" || c === '"') {
        const close = findClose(this.text, c, i + 1);
        i = close < 0 ? this.text.length : close;
      } else if (c === "\\") i++;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    this.#append("");
    return i - 1;
  }

  #quoted(quote: string, i: number): number {
    const close = findClose(this.text, quote, i + 1);
    const end = close < 0 ? this.text.length : close;
    this.#append(quote === "`" ? "" : this.text.slice(i + 1, end));
    return end;
  }
}

function simpleCommands(command: string): string[][] {
  return new Splitter(command).run();
}

function findClose(text: string, quote: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (quote === '"' && text.charAt(i) === "\\") i++;
    else if (text.charAt(i) === quote) return i;
  }
  return -1;
}

/** The words of a simple command after `time`, `env`, `timeout <n>` and env assignments. */
function programWords(words: readonly string[]): string[] {
  let rest = [...words];
  for (;;) {
    const first = rest[0];
    if (first === undefined) return rest;
    if (ASSIGNMENT.test(first) || first === "time" || first === "env") rest = rest.slice(1);
    else if (first === "timeout") {
      rest = rest.slice(1);
      while (rest[0]?.startsWith("-")) rest = rest.slice(1);
      rest = rest.slice(1);
    } else return rest;
  }
}

/** The first simple command that decides the bucket, as program words; null when none. */
function decidingWords(command: string): string[] | null {
  for (const simple of simpleCommands(command)) {
    const words = programWords(simple);
    const program = words[0];
    if (program === undefined || SKIPPED.has(program)) continue;
    return words;
  }
  return null;
}

function devdBucket(a: string | undefined): BucketName {
  const named = new Map<string, BucketName>([
    ["poll", "wait"],
    ["verify", "verify"],
    ["review", "review"],
    ["ship", "ship"],
    ["pmv", "pmv"],
  ]);
  return (a === undefined ? undefined : named.get(a)) ?? "devd";
}

function checkBucket(words: readonly string[]): boolean {
  const [p = "", a = "", b = ""] = words;
  if (p === "bun") return a === "test" || (a === "run" && BUN_SCRIPT.test(b));
  if (p === "bash") return CHECK_SCRIPTS.test(a);
  return CHECK_SCRIPTS.test(p) || CHECK_PROGRAMS.has(p);
}

function bashBucket(words: readonly string[] | null): BucketName {
  const [p, a] = words ?? [];
  if (words === null || p === undefined) return "other";
  if (WAIT_PROGRAMS.has(p) || (p === "tail" && a === "-f")) return "wait";
  if (p === "devd") return devdBucket(a);
  if (p === "git") return "git";
  return checkBucket(words) ? "test-run" : "other";
}

/** The `other_commands` key: program and first argument, cut to 40 characters. */
function keyOf(command: string): string {
  const first = simpleCommands(command)[0] ?? [];
  return programWords(first).slice(0, 2).join(" ").slice(0, KEY_MAX) || "(empty)";
}

type Turn = { bucket: BucketName; key: string };

function classify(blocks: readonly Block[]): Turn {
  const tool = blocks.find((b) => b.type === "tool_use");
  if (tool === undefined) return { bucket: "no-tool", key: "" };
  if (tool.name === "Bash") {
    const input = tool.input;
    const command =
      typeof input === "object" && input !== null && "command" in input ? input.command : undefined;
    if (typeof command !== "string") return { bucket: "other", key: "(no command)" };
    return { bucket: bashBucket(decidingWords(command)), key: keyOf(command) };
  }
  if (tool.name !== undefined && FILE_TOOLS.has(tool.name)) return { bucket: "file", key: "" };
  return { bucket: "other-tool", key: "" };
}

function emptyBucket(): Bucket {
  return {
    turns: 0,
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
  };
}

function emptyBuckets(): Record<BucketName, Bucket> {
  return {
    verify: emptyBucket(),
    review: emptyBucket(),
    ship: emptyBucket(),
    pmv: emptyBucket(),
    "test-run": emptyBucket(),
    git: emptyBucket(),
    devd: emptyBucket(),
    wait: emptyBucket(),
    other: emptyBucket(),
    file: emptyBucket(),
    "other-tool": emptyBucket(),
    "no-tool": emptyBucket(),
  };
}

const OTHER_COMMAND_LIMIT = 10;

/** Tokens per bucket for the messages a session's token total counts. */
export function bucketsOfMessages(messages: readonly CountedMessage[]): BucketReport {
  const buckets = emptyBuckets();
  const others = new Map<string, OtherCommand>();
  for (const m of messages) {
    const turn = classify(m.blocks);
    const b = buckets[turn.bucket];
    const u = m.usage;
    b.turns++;
    b.input_tokens += u.input_tokens;
    b.cache_read_tokens += u.cache_read_input_tokens;
    b.cache_creation_tokens += u.cache_creation_input_tokens;
    b.output_tokens += u.output_tokens;
    if (turn.bucket === "other") {
      const entry = others.get(turn.key) ?? { command: turn.key, turns: 0, tokens: 0 };
      entry.turns++;
      entry.tokens +=
        u.input_tokens +
        u.cache_read_input_tokens +
        u.cache_creation_input_tokens +
        u.output_tokens;
      others.set(turn.key, entry);
    }
  }
  const other_commands = [...others.values()]
    .sort((x, y) => y.tokens - x.tokens || (x.command < y.command ? -1 : 1))
    .slice(0, OTHER_COMMAND_LIMIT);
  return { buckets, other_commands };
}

/** The bucket of a turn by its first `tool_use` block, or null when it has none. */
export function toolBucket(blocks: readonly Block[]): BucketName | null {
  return blocks.some((b) => b.type === "tool_use") ? classify(blocks).bucket : null;
}

/** Tokens per bucket for turns whose bucket is already known. */
export function bucketTable(
  turns: Iterable<{ readonly bucket: BucketName; readonly usage: SessionUsage }>,
): Record<BucketName, Bucket> {
  const buckets = emptyBuckets();
  for (const { bucket, usage } of turns) {
    const b = buckets[bucket];
    b.turns++;
    b.input_tokens += usage.input_tokens;
    b.cache_read_tokens += usage.cache_read_tokens;
    b.cache_creation_tokens += usage.cache_creation_tokens;
    b.output_tokens += usage.output_tokens;
  }
  return buckets;
}

/** The buckets of the session's transcript files (the same messages its total counts). */
export function bucketsOfFiles(files: readonly TranscriptFile[]): BucketReport {
  return bucketsOfMessages(countedMessages(files));
}

/** The buckets of one transcript file's text. */
export function bucketsOf(text: string): BucketReport {
  return bucketsOfFiles([{ path: "main.jsonl", text }]);
}
