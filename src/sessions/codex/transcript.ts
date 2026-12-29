import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { SegmentMessage, SessionUsage } from "../../core/store.ts";

const Count = z.number().int().nonnegative();

/** The counts of one model call in a `token_count` event; `input_tokens` holds the cached part. */
const CallUsage = z.object({
  input_tokens: Count,
  cached_input_tokens: Count.default(0),
  cache_write_input_tokens: Count.default(0),
  output_tokens: Count,
  total_tokens: Count.optional(),
});

/** The part of a Codex rollout line this reader uses. */
const Line = z.object({
  timestamp: z.string(),
  type: z.string(),
  payload: z.looseObject({}).optional(),
});

const TokenCount = z.object({
  type: z.literal("token_count"),
  info: z.object({
    total_token_usage: z.object({ total_tokens: Count }),
    last_token_usage: CallUsage,
  }),
});

const SessionMeta = z.object({ cli_version: z.string().optional() });
const TurnContext = z.object({ model: z.string().optional() });

/** The rollout line as an object, or null when it is torn or not a line this reader uses. */
function lineOf(raw: string) {
  try {
    const line = Line.safeParse(JSON.parse(raw));
    return line.success ? line.data : null;
  } catch {
    return null;
  }
}

/** The turn one `token_count` payload holds, without its model and version; null for any other. */
function turnOf(payload: unknown, timestamp: string) {
  const count = TokenCount.safeParse(payload);
  const at = Date.parse(timestamp);
  if (!count.success || !Number.isFinite(at)) return null;
  const u = count.data.info.last_token_usage;
  const cached = Math.min(u.cached_input_tokens, u.input_tokens);
  const written = Math.min(u.cache_write_input_tokens, u.input_tokens - cached);
  return {
    id: `codex-${count.data.info.total_token_usage.total_tokens}`,
    at,
    usage: {
      input_tokens: u.input_tokens - cached - written,
      cache_read_tokens: cached,
      cache_creation_tokens: written,
      output_tokens: u.output_tokens,
    },
  };
}

/**
 * The turns of a Codex rollout file (`~/.codex/sessions/<y>/<m>/<d>/rollout-*.jsonl`), one per
 * `token_count` event that carries a call's usage. The CLI version is `session_meta.cli_version`,
 * read once for the file; the model of a turn is the `model` of the last `turn_context` before it.
 * The turn id is the running total of tokens, which never repeats, so a repeated event counts
 * once. Cached input is a cache read and is taken out of the uncached input.
 */
export function codexMessages(text: string): SegmentMessage[] {
  let version: string | null = null;
  let model: string | null = null;
  const byId = new Map<string, SegmentMessage>();
  for (const raw of text.split("\n")) {
    const line = raw.trim() === "" ? null : lineOf(raw);
    if (line === null) continue;
    if (line.type === "session_meta") {
      version = SessionMeta.safeParse(line.payload).data?.cli_version ?? version;
      continue;
    }
    if (line.type === "turn_context") {
      model = TurnContext.safeParse(line.payload).data?.model ?? model;
      continue;
    }
    const turn = line.type === "event_msg" ? turnOf(line.payload, line.timestamp) : null;
    if (turn !== null) byId.set(turn.id, { ...turn, model, tool: "codex", cli_version: version });
  }
  return [...byId.values()];
}

/** Locate a live rollout under the worker's Codex home using the registered conversation ID. */
export function findCodexTranscript(home: string, nativeId: string): string | null {
  if (!z.uuid().safeParse(nativeId).success) return null;
  return findRollout(join(home, "sessions"), `-${nativeId}.jsonl`, 3);
}

function findRollout(directory: string, suffix: string, depth: number): string | null {
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
    throw e;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (
      depth === 0 &&
      entry.isFile() &&
      entry.name.startsWith("rollout-") &&
      entry.name.endsWith(suffix)
    )
      return path;
    if (depth > 0 && entry.isDirectory() && /^\d+$/.test(entry.name)) {
      const found = findRollout(path, suffix, depth - 1);
      if (found !== null) return found;
    }
  }
  return null;
}

/** Read usage and model evidence from the rollout of the registered worker conversation. */
export function measureCodexTranscript(home: string, nativeId: string) {
  const path = findCodexTranscript(home, nativeId);
  if (path === null) return null;
  const messages = codexMessages(readFileSync(path, "utf8"));
  const usage: SessionUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
  };
  for (const message of messages) {
    usage.input_tokens += message.usage.input_tokens;
    usage.output_tokens += message.usage.output_tokens;
    usage.cache_read_tokens += message.usage.cache_read_tokens;
    usage.cache_creation_tokens += message.usage.cache_creation_tokens;
  }
  return { usage, messages, buckets: null };
}
