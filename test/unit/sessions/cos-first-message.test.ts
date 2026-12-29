import { describe, expect, test } from "bun:test";
import type { SessionRow } from "../../../src/core/store.ts";
import { freshConversationMessage } from "../../../src/sessions/relocate.ts";

function row(over: Partial<SessionRow>): SessionRow {
  const base: SessionRow = {
    session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/home/u",
    status: "gone",
    state: "stopped",
    substate: "unrecorded",
    seq: 1,
    started_at: 1_000,
    resumed_at: null,
    final_usage_at: null,
    exit_reason: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
    blocks_in_row: 0,
    idle_since: null,
    auto_resumes: 0,
    nudges_in_attempt: 0,
    stopping_since: null,
    unreachable_error: null,
    power_state: null,
    last_activity_at: null,
    liveness: null,
    unreachable_since: null,
    unreachable_from: null,
  };
  return { ...base, ...over };
}

describe("the first message of a new conversation", () => {
  const cos = row({});
  const both: ("context-limit" | "file-gone")[] = ["context-limit", "file-gone"];
  for (const cause of both) {
    test(`a chief of staff, ${cause}`, () => {
      const m = freshConversationMessage(cos, "Audit now.", cause);
      expect(m).toContain("chief of staff");
      expect(m).toContain("Audit now.");
      expect(m).toContain("handoff notes");
      expect(m).toContain("open messages");
      expect(m).not.toMatch(/Engineer|card|branch|worktree/);
    });
  }
  test("the two causes give different reasons", () => {
    expect(freshConversationMessage(cos, "x", "context-limit")).not.toBe(
      freshConversationMessage(cos, "x", "file-gone"),
    );
  });
  test("an Engineer with a card names the card and its branch", () => {
    const m = freshConversationMessage(
      row({ role: "engineer", name: "eng:A-1", card_id: "A-1", project: "P" }),
      "Go on.",
    );
    expect(m).toContain("You are the Engineer for card A-1, on branch devd/A-1.");
  });
});
