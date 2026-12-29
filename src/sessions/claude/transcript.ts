import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { SessionUsage } from "../../core/store.ts";

const Count = z.number().int().nonnegative();

/**
 * The part of a transcript entry devd reads: an `assistant` entry and its message's usage.
 * Other keys are ignored.
 */
const AssistantEntry = z.object({
  type: z.literal("assistant"),
  isSidechain: z.boolean().optional(),
  timestamp: z.unknown().optional(),
  message: z.object({
    id: z.string().optional(),
    model: z.unknown().optional(),
    content: z.unknown().optional(),
    usage: z.object({
      input_tokens: Count,
      cache_read_input_tokens: Count.default(0),
      cache_creation_input_tokens: Count.default(0),
      output_tokens: Count,
    }),
  }),
});
type Usage = z.infer<typeof AssistantEntry>["message"]["usage"];

/** The part of a content block the bucket classifier reads. */
export type Block = { readonly type: string; readonly name?: string; readonly input?: unknown };

/** One counted message: its usage and its content blocks, merged in file order. */
export type CountedMessage = {
  readonly usage: Usage;
  readonly blocks: readonly Block[];
  /** The line's `timestamp` in epoch ms; null when missing or unparseable. */
  readonly at: number | null;
  /** The message's `model`; null when missing. */
  readonly model: string | null;
};

type Meta = { readonly at: number | null; readonly model: string | null };

function atOf(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

function modelOf(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

const BlockShape = z.looseObject({
  type: z.string(),
  name: z.string().optional(),
  input: z.unknown().optional(),
});

/** The shape of a message's content list, built once: zod compiles a schema on its first parse. */
export const BLOCK_LIST = z.array(z.unknown());

export function blocksOf(content: unknown): Block[] {
  const list = BLOCK_LIST.safeParse(content);
  if (!list.success) return [];
  const out: Block[] = [];
  for (const item of list.data) {
    const b = BlockShape.safeParse(item);
    if (b.success)
      out.push({
        type: b.data.type,
        ...(b.data.name === undefined ? {} : { name: b.data.name }),
        input: b.data.input,
      });
  }
  return out;
}

/** The four token counts of the audit's sets, and their total. */
export type TokenSet = {
  readonly input: number;
  readonly cache_read: number;
  readonly cache_creation: number;
  readonly output: number;
  readonly total: number;
};

/** One transcript file the count reads: where it is and what it holds. */
export type TranscriptFile = { readonly path: string; readonly text: string };

/** What the audit of one session's transcript files reports. */
export type TranscriptAudit = {
  readonly lines: number;
  readonly torn_lines: number;
  readonly assistant_entries: number;
  readonly messages: number;
  readonly unnamed_entries: number;
  readonly sidechain_entries: number;
  readonly duplicate_ids_with_different_usage: number;
  readonly files: readonly { readonly path: string; readonly messages: number }[];
  readonly counted: TokenSet;
  readonly main_only: TokenSet;
  readonly sidechain_and_subagent: TokenSet;
  readonly entry_sum: TokenSet;
};

function sameUsage(a: Usage, b: Usage): boolean {
  return (
    a.input_tokens === b.input_tokens &&
    a.cache_read_input_tokens === b.cache_read_input_tokens &&
    a.cache_creation_input_tokens === b.cache_creation_input_tokens &&
    a.output_tokens === b.output_tokens
  );
}

function sumUsage(usages: Iterable<Usage>): TokenSet {
  let input = 0;
  let cache_read = 0;
  let cache_creation = 0;
  let output = 0;
  for (const u of usages) {
    input += u.input_tokens;
    cache_read += u.cache_read_input_tokens;
    cache_creation += u.cache_creation_input_tokens;
    output += u.output_tokens;
  }
  return {
    input,
    cache_read,
    cache_creation,
    output,
    total: input + cache_read + cache_creation + output,
  };
}

function minus(a: TokenSet, b: TokenSet): TokenSet {
  return {
    input: a.input - b.input,
    cache_read: a.cache_read - b.cache_read,
    cache_creation: a.cache_creation - b.cache_creation,
    output: a.output - b.output,
    total: a.total - b.total,
  };
}

/** One line of a file: not JSON (torn), or the assistant entry it holds, or neither. */
type Line =
  | { readonly kind: "torn" }
  | { readonly kind: "other"; readonly assistant: boolean }
  | {
      readonly kind: "entry";
      readonly id: string | undefined;
      readonly usage: Usage;
      readonly blocks: readonly Block[];
      readonly sidechain: boolean;
      readonly meta: Meta;
    };

function readLine(line: string): Line {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    // A line Claude Code is still writing.
    return { kind: "torn" };
  }
  const parsed = AssistantEntry.safeParse(json);
  if (parsed.success)
    return {
      kind: "entry",
      id: parsed.data.message.id,
      usage: parsed.data.message.usage,
      blocks: blocksOf(parsed.data.message.content),
      sidechain: parsed.data.isSidechain === true,
      meta: { at: atOf(parsed.data.timestamp), model: modelOf(parsed.data.message.model) },
    };
  const assistant =
    typeof json === "object" && json !== null && "type" in json && json.type === "assistant";
  return { kind: "other", assistant };
}

/**
 * The assistant entry one line holds, as the count reads it: its message id, usage and content
 * blocks; null for any other line.
 */
export function usageEntry(line: string): {
  readonly id: string | undefined;
  readonly usage: SessionUsage;
  readonly blocks: readonly Block[];
} | null {
  const l = readLine(line);
  if (l.kind !== "entry") return null;
  return {
    id: l.id,
    usage: {
      input_tokens: l.usage.input_tokens,
      cache_read_tokens: l.usage.cache_read_input_tokens,
      cache_creation_tokens: l.usage.cache_creation_input_tokens,
      output_tokens: l.usage.output_tokens,
    },
    blocks: l.blocks,
  };
}

/** The usage of each message id (the last entry wins) and of each entry without an id. */
class Tally {
  readonly byMessage = new Map<string, Usage>();
  readonly unnamed: Usage[] = [];
  readonly blocks = new Map<string, Block[]>();
  readonly unnamedBlocks: (readonly Block[])[] = [];
  readonly metas = new Map<string, Meta>();
  readonly unnamedMetas: Meta[] = [];
  add(id: string | undefined, usage: Usage, blocks: readonly Block[] = [], meta?: Meta): void {
    const m = meta ?? { at: null, model: null };
    if (id === undefined) {
      this.unnamed.push(usage);
      this.unnamedBlocks.push(blocks);
      this.unnamedMetas.push(m);
    } else {
      this.byMessage.set(id, usage);
      this.metas.set(id, m);
      this.blocks.set(id, [...(this.blocks.get(id) ?? []), ...blocks]);
    }
  }
  messages(): CountedMessage[] {
    return [
      ...[...this.byMessage].map(([id, usage]) => ({
        usage,
        blocks: this.blocks.get(id) ?? [],
        at: this.metas.get(id)?.at ?? null,
        model: this.metas.get(id)?.model ?? null,
      })),
      ...this.unnamed.map((usage, i) => ({
        usage,
        blocks: this.unnamedBlocks[i] ?? [],
        at: this.unnamedMetas[i]?.at ?? null,
        model: this.unnamedMetas[i]?.model ?? null,
      })),
    ];
  }
  sum(): TokenSet {
    return sumUsage([...this.byMessage.values(), ...this.unnamed]);
  }
}

/**
 * Reads the files in the order given (the main file first) and returns everything the
 * count and the audit need. This is the one place the count rule lives: the usage of
 * every distinct message id, each once across all the files (the last entry seen wins),
 * plus every entry without an id. Claude Code writes one entry per content block, each
 * with the whole message's usage, so a plain sum over entries counts a message several
 * times.
 */
function scanner(files: readonly TranscriptFile[]): Scanner {
  const s = new Scanner();
  files.forEach((file, index) => {
    s.file(file, index === 0);
  });
  return s;
}

function scan(files: readonly TranscriptFile[]): TranscriptAudit {
  return scanner(files).result();
}

/**
 * The messages the session's token total counts, each with its usage and its content
 * blocks (blocks of lines that share an id merged in file order).
 */
export function countedMessages(files: readonly TranscriptFile[]): CountedMessage[] {
  return scanner(files).messages();
}

class Scanner {
  readonly #counted = new Tally();
  readonly #mainOnly = new Tally();
  readonly #all: Usage[] = [];
  readonly #seen = new Map<string, Usage[]>();
  readonly #perFile: { path: string; messages: number }[] = [];
  #lines = 0;
  #torn = 0;
  #assistantEntries = 0;
  #sidechain = 0;

  file(file: TranscriptFile, isMain: boolean): void {
    const ids = new Set<string>();
    for (const text of file.text.split("\n")) {
      if (text.trim() === "") continue;
      this.#lines++;
      this.#line(readLine(text), isMain, ids);
    }
    this.#perFile.push({ path: file.path, messages: ids.size });
  }

  #line(line: Line, isMain: boolean, ids: Set<string>): void {
    if (line.kind === "torn") {
      this.#torn++;
      return;
    }
    if (line.kind === "other") {
      this.#assistantEntries += line.assistant ? 1 : 0;
      return;
    }
    this.#assistantEntries++;
    this.#sidechain += line.sidechain ? 1 : 0;
    this.#all.push(line.usage);
    this.#counted.add(line.id, line.usage, line.blocks, line.meta);
    if (isMain && !line.sidechain) this.#mainOnly.add(line.id, line.usage);
    if (line.id === undefined) return;
    ids.add(line.id);
    this.#seen.set(line.id, [...(this.#seen.get(line.id) ?? []), line.usage]);
  }

  messages(): CountedMessage[] {
    return this.#counted.messages();
  }

  result(): TranscriptAudit {
    const counted = this.#counted.sum();
    const mainOnly = this.#mainOnly.sum();
    return {
      lines: this.#lines,
      torn_lines: this.#torn,
      assistant_entries: this.#assistantEntries,
      messages: this.#counted.byMessage.size,
      unnamed_entries: this.#counted.unnamed.length,
      sidechain_entries: this.#sidechain,
      duplicate_ids_with_different_usage: [...this.#seen.values()].filter(disagree).length,
      files: this.#perFile,
      counted,
      main_only: mainOnly,
      sidechain_and_subagent: minus(counted, mainOnly),
      entry_sum: sumUsage(this.#all),
    };
  }
}

function disagree(usages: readonly Usage[]): boolean {
  const first = usages[0];
  return first !== undefined && usages.some((u) => !sameUsage(u, first));
}

/**
 * The session's usage in its transcript files (the main file first, then the others in
 * the order `sessionFiles` gives). Sidechain and subagent calls are billed to the
 * session, so they are counted. `input_tokens` already excludes cached input. Claude
 * Code's auxiliary calls are in no transcript file and are not counted.
 */
export function transcriptUsage(files: readonly TranscriptFile[]): SessionUsage {
  const { counted } = scan(files);
  return {
    input_tokens: counted.input,
    cache_read_tokens: counted.cache_read,
    cache_creation_tokens: counted.cache_creation,
    output_tokens: counted.output,
  };
}

/** What the audit reports about the session's transcript files. */
export function auditTranscript(files: readonly TranscriptFile[]): TranscriptAudit {
  return scan(files);
}

/** Where Claude Code keeps transcripts: `<config dir>/projects/<project>/<session id>.jsonl`. */
export function claudeProjectsDir(env: Readonly<Record<string, string | undefined>>): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir === undefined || dir === ""
    ? join(env.HOME ?? homedir(), ".claude", "projects")
    : join(dir, "projects");
}

/**
 * The session's transcript file, or null when Claude Code has not written one yet. The
 * project folder's name is derived from the working directory; the file is found by
 * session id instead, so devd does not depend on that rule.
 */
export function findTranscript(projectsDir: string, sessionId: string): string | null {
  if (!existsSync(projectsDir)) return null;
  for (const project of readdirSync(projectsDir).sort()) {
    const path = join(projectsDir, project, `${sessionId}.jsonl`);
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * Every `*.jsonl` file under `dir` at any depth, as paths relative to `dir`. Empty when
 * `dir` (or a subdirectory that goes away while it is read) is missing; any other read
 * error is thrown, so a count never silently leaves files out. The order is the file
 * system's: `sessionFiles` sorts it.
 */
export function listJsonl(
  dir: string,
  read: (path: string) => Dirent[] = readDirents,
  rel = "",
): string[] {
  const found: string[] = [];
  for (const entry of readOrEmpty(read, join(dir, rel))) {
    const path = rel === "" ? entry.name : join(rel, entry.name);
    if (entry.isDirectory()) found.push(...listJsonl(dir, read, path));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push(path);
  }
  return found;
}

function readDirents(path: string): Dirent[] {
  return readdirSync(path, { withFileTypes: true });
}

/** The directory's entries; none when it is missing. Any other error is thrown. */
function readOrEmpty(read: (path: string) => Dirent[], path: string): Dirent[] {
  try {
    return read(path);
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
}

function isMissing(e: unknown): boolean {
  return e instanceof Error && "code" in e && (e.code === "ENOENT" || e.code === "ENOTDIR");
}

/**
 * The files a session's count reads: the main file, then every `*.jsonl` under the
 * directory `<project>/<session id>/` (subagent and sidechain transcripts) sorted by
 * path in byte order. The sort is applied to whatever `enumerate` returns, so the
 * count does not depend on the file system's order.
 */
export function sessionFiles(
  mainPath: string,
  enumerate: (dir: string) => readonly string[] = listJsonl,
): string[] {
  const dir = mainPath.replace(/\.jsonl$/, "");
  const extra = [...enumerate(dir)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return [mainPath, ...extra.map((rel) => join(dir, rel))];
}

/**
 * The transcript files of a session's conversations, each with its sub-files: the session's
 * own id first, then `conversationId` when a restart made a new one. A conversation with no
 * file is left out, so the usage of the earlier conversation still counts.
 */
export function conversationFiles(
  projectsDir: string,
  sessionId: string,
  conversationId?: string,
  enumerate?: (dir: string) => readonly string[],
): string[] {
  const ids = conversationId === undefined ? [sessionId] : [sessionId, conversationId];
  return ids.flatMap((id) => {
    const main = findTranscript(projectsDir, id);
    return main === null ? [] : sessionFiles(main, enumerate);
  });
}

/** The session's transcript files with their text; null when it has no main file. */
export function readSessionTranscript(
  projectsDir: string,
  sessionId: string,
  enumerate?: (dir: string) => readonly string[],
  conversationId?: string,
): TranscriptFile[] | null {
  const paths = conversationFiles(projectsDir, sessionId, conversationId, enumerate);
  if (paths.length === 0) return null;
  return paths.map((path) => ({ path, text: readFileSync(path, "utf8") }));
}
