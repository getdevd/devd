import { z } from "zod";
import type { SegmentMessage } from "../../core/store.ts";
import { type Block, blocksOf, type TranscriptFile } from "./transcript.ts";

/** The model name of an entry that no model produced. */
export const SYNTHETIC_MODEL = "<synthetic>";

const Count = z.number().int().nonnegative();

/** The part of an assistant entry that segments read: its id, model, time and usage. */
const TimedEntry = z.object({
  type: z.literal("assistant"),
  timestamp: z.string(),
  version: z.string().optional(),
  message: z.object({
    id: z.string(),
    model: z.string().optional(),
    content: z.unknown().optional(),
    usage: z.object({
      input_tokens: Count,
      cache_read_input_tokens: Count.default(0),
      cache_creation_input_tokens: Count.default(0),
      output_tokens: Count,
    }),
  }),
});

/** The command of a Bash call that runs in the background, or null when the block is not one. */
function backgroundOf(block: Block | undefined): string | null {
  if (block === undefined) return null;
  if (block.type !== "tool_use" || block.name !== "Bash") return null;
  const input = BashInput.safeParse(block.input);
  return input.success && input.data.run_in_background === true ? input.data.command : null;
}

const BashInput = z.looseObject({
  command: z.string().default(""),
  run_in_background: z.boolean().optional(),
});

/** The message one line holds with its time and model, or null when it has no valid time. */
export function entryOf(text: string): SegmentMessage | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const e = TimedEntry.safeParse(json);
  if (!e.success) return null;
  const at = Date.parse(e.data.timestamp);
  if (!Number.isFinite(at)) return null;
  // A `<synthetic>` entry is devd's or the tool's own notice, not a model turn.
  if (e.data.message.model === SYNTHETIC_MODEL) return null;
  const u = e.data.message.usage;
  const blocks = blocksOf(e.data.message.content);
  return {
    calls_tool: blocks.some((b) => b.type === "tool_use"),
    background: backgroundOf(blocks.filter((b) => b.type === "tool_use").at(-1)),
    id: e.data.message.id,
    model: e.data.message.model ?? null,
    tool: "claude",
    cli_version: e.data.version ?? null,
    at,
    usage: {
      input_tokens: u.input_tokens,
      cache_read_tokens: u.cache_read_input_tokens,
      cache_creation_tokens: u.cache_creation_input_tokens,
      output_tokens: u.output_tokens,
    },
  };
}

const PromptEntry = z.object({
  type: z.literal("user"),
  isSidechain: z.boolean().optional(),
  isMeta: z.boolean().optional(),
  message: z.object({ content: z.unknown().optional() }),
});

/** True for a line that holds a prompt typed to the session, not a tool result. */
function isPromptLine(text: string): boolean {
  if (!text.includes('"user"')) return false;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return false;
  }
  const e = PromptEntry.safeParse(json);
  if (!e.success || e.data.isSidechain === true || e.data.isMeta === true) return false;
  const c = e.data.message.content;
  return typeof c === "string" || blocksOf(c).some((b) => b.type !== "tool_result");
}

/**
 * Each message of the files once, by message id (the last entry wins), with its own time
 * and model. An entry with no id, no valid time or a torn line is left out.
 */
export function timedMessages(files: readonly TranscriptFile[]): SegmentMessage[] {
  const byId = new Map<string, SegmentMessage>();
  let lastId: string | null = null;
  for (const file of files) {
    for (const text of file.text.split("\n")) {
      if (lastId !== null && isPromptLine(text)) {
        markPrompted(byId, lastId);
        continue;
      }
      const m = text.trim() === "" ? null : entryOf(text);
      if (m === null) continue;
      lastId = m.id;
      mergeLine(byId, m);
    }
  }
  return [...byId.values()];
}

function markPrompted(byId: Map<string, SegmentMessage>, id: string): void {
  const last = byId.get(id);
  if (last !== undefined) byId.set(id, { ...last, prompted_after: true });
}

/** One message is written as several lines, one for each content block: keep what any line holds. */
function mergeLine(byId: Map<string, SegmentMessage>, m: SegmentMessage): void {
  const before = byId.get(m.id);
  byId.set(m.id, {
    ...m,
    calls_tool: before?.calls_tool === true || m.calls_tool === true,
    // The last tool record decides, so a later foreground call clears an earlier background one.
    background: m.calls_tool === true ? m.background : (before?.background ?? null),
    ...(before?.prompted_after === true ? { prompted_after: true } : {}),
  });
}
