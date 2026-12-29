import { z } from "zod";
import type { ForbiddenCall, TokenUsage } from "./reviewer.ts";

const Count = z.number().int().nonnegative();

/** Usage as `codex exec --json` reports it in `turn.completed`. Cached input is part of input. */
const Usage = z.object({
  input_tokens: Count,
  cached_input_tokens: Count.default(0),
  output_tokens: Count,
});

const CodexEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("item.completed"),
    item: z.object({ id: z.string().optional(), type: z.string(), text: z.string().optional() }),
  }),
  z.object({
    type: z.literal("item.started"),
    item: z.object({
      id: z.string().optional(),
      type: z.string(),
      command: z.string().optional(),
    }),
  }),
  z.object({ type: z.literal("turn.completed"), usage: Usage }),
  z.object({ type: z.literal("turn.failed"), error: z.object({ message: z.string() }) }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);

const FORBIDDEN_PREFIX = "unsupported call:";
const KNOWN_TOOLS: readonly string[] = ["exec", "shell", "apply_patch", "read_file"];

/**
 * The record of one complete stdout line when it is a forbidden tool call: an `error`
 * event, or a `turn.failed` event, whose message starts with `unsupported call:`. Item
 * text, such as an agent message that quotes the phrase, never counts.
 */
export function forbiddenCall(line: string): ForbiddenCall | null {
  const event = parseLine(line);
  if (event === null) return null;
  let message: string;
  if (event.type === "error") message = event.message;
  else if (event.type === "turn.failed") message = event.error.message;
  else return null;
  if (!message.startsWith(FORBIDDEN_PREFIX)) return null;
  const name = message.startsWith(`${FORBIDDEN_PREFIX} `)
    ? message.slice(FORBIDDEN_PREFIX.length + 1)
    : null;
  const tool = name !== null && KNOWN_TOOLS.includes(name) ? name : "unknown";
  return { reason: "forbidden tool call", event_type: event.type, tool };
}

/** The command line of a started shell command on one stdout line, else null. */
export function startedCommand(line: string): string | null {
  const event = parseLine(line);
  if (event === null || event.type !== "item.started") return null;
  return event.item.type === "command_execution" ? (event.item.command ?? "") : null;
}

/** The text of a completed `agent_message` item on one stdout line, else null. */
export function agentMessage(line: string): string | null {
  const event = parseLine(line);
  if (event === null || event.type !== "item.completed") return null;
  return event.item.type === "agent_message" ? (event.item.text ?? null) : null;
}

/** The failure text of a forbidden call, built from the record only. */
export function describeForbidden(f: ForbiddenCall): string {
  const base = `${f.reason}: ${f.event_type} event, tool ${f.tool}`;
  return f.command === undefined ? base : `${base}, command: ${f.command}`;
}

export type CodexRun = {
  /** The last agent message: the reviewer's answer. */
  readonly message: string | null;
  readonly usage: TokenUsage | null;
  readonly failure: string | null;
  /** The shell commands the call started: its only way to read a file. */
  readonly toolCalls: number;
};

/** One stdout line as an event this module reads, else null. */
export function parseLine(line: string): z.infer<typeof CodexEvent> | null {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = CodexEvent.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/**
 * Reads the JSONL event stream. Lines that are not one of the events used here are
 * skipped. Token usage maps to the cards table's columns: input excludes cached
 * input, cached input is a cache read, and codex reports no cache creation.
 */
export function readCodexEvents(stdout: string): CodexRun {
  let message: string | null = null;
  let failure: string | null = null;
  let toolCalls = 0;
  const total = { input: 0, cached: 0, output: 0, turns: 0 };
  for (const line of stdout.split("\n")) {
    const event = parseLine(line);
    if (event === null) continue;
    switch (event.type) {
      case "item.started":
        if (event.item.type === "command_execution") toolCalls += 1;
        break;
      case "item.completed":
        if (event.item.type === "agent_message" && event.item.text !== undefined) {
          message = event.item.text;
        }
        break;
      case "turn.completed": {
        const u = event.usage;
        const cached = Math.min(u.cached_input_tokens, u.input_tokens);
        total.input += u.input_tokens - cached;
        total.cached += cached;
        total.output += u.output_tokens;
        total.turns += 1;
        break;
      }
      case "turn.failed":
        failure = event.error.message;
        break;
      case "error":
        failure = event.message;
        break;
    }
  }
  const usage: TokenUsage | null =
    total.turns === 0
      ? null
      : {
          input_tokens: total.input,
          cache_read_tokens: total.cached,
          cache_creation_tokens: 0,
          output_tokens: total.output,
        };
  return { message, usage, failure, toolCalls };
}
