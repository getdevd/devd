import type { TurnUsage, UsageSource } from "../../metrics/usage-source.ts";
import { countedMessages, readSessionTranscript, type TranscriptFile } from "./transcript.ts";

/** The turns of a session's transcript files, one per counted message. */
export function claudeTurns(files: readonly TranscriptFile[]): TurnUsage[] {
  return countedMessages(files).map((m) => ({
    runtime: "claude",
    model: m.model,
    at: m.at,
    input: m.usage.input_tokens,
    cache_read: m.usage.cache_read_input_tokens,
    cache_write: m.usage.cache_creation_input_tokens,
    output: m.usage.output_tokens,
  }));
}

/** The Claude adapter; it reads transcripts under `projectsDir`. */
export function claudeUsageSource(projectsDir: string): UsageSource {
  return {
    runtime: "claude",
    turns(session) {
      const files = readSessionTranscript(
        projectsDir,
        session.session_id,
        undefined,
        session.conversation_id,
      );
      return files === null ? null : claudeTurns(files);
    },
  };
}
