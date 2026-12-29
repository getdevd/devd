import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  claudeProjectsDir,
  findTranscript,
  transcriptUsage,
} from "../../../src/sessions/claude/transcript.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { assistant } from "../../helpers/transcript-fixture.ts";

const one = (text: string) => [{ path: "main.jsonl", text }];

describe("transcript usage", () => {
  test("sums each assistant message once, however many entries repeat its id", () => {
    const text = [
      JSON.stringify({ type: "user", message: { role: "user", content: "go" } }),
      assistant("msg_1", [2, 100, 50, 7]),
      assistant("msg_1", [2, 100, 50, 7]),
      assistant("msg_2", [3, 150, 0, 11]),
      JSON.stringify({ type: "system", subtype: "x" }),
      assistant("msg_2", [3, 150, 0, 11]),
      assistant("msg_3", [1, 0, 20, 5]),
    ].join("\n");
    expect(transcriptUsage(one(text))).toEqual({
      input_tokens: 6,
      cache_read_tokens: 250,
      cache_creation_tokens: 70,
      output_tokens: 23,
    });
  });

  test("counts sidechain entries, skips entries without usage, and a torn last line", () => {
    const text = [
      assistant("msg_1", [1, 2, 3, 4]),
      assistant("msg_side", [100, 100, 100, 100], { isSidechain: true }),
      JSON.stringify({ type: "assistant", message: { id: "msg_9", role: "assistant" } }),
      assistant("msg_2", [1, 1, 1, 1]).slice(0, 40),
    ].join("\n");
    expect(transcriptUsage(one(text))).toEqual({
      input_tokens: 101,
      cache_read_tokens: 102,
      cache_creation_tokens: 103,
      output_tokens: 104,
    });
  });

  test("a transcript with no assistant message has zero usage", () => {
    expect(transcriptUsage(one(""))).toEqual({
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    });
  });
});

describe("transcript file", () => {
  test("lives in the Claude config dir's projects folder, under any project directory", () => {
    expect(claudeProjectsDir({ HOME: "/home/u" })).toBe("/home/u/.claude/projects");
    expect(claudeProjectsDir({ HOME: "/home/u", CLAUDE_CONFIG_DIR: "/c" })).toBe("/c/projects");
    const dir = tempDir();
    mkdirSync(join(dir, "-repo-a"));
    mkdirSync(join(dir, "-repo-b"));
    writeFileSync(join(dir, "-repo-b", "abc.jsonl"), "");
    writeFileSync(join(dir, "-repo-a", "other.jsonl"), "");
    expect(findTranscript(dir, "abc")).toBe(join(dir, "-repo-b", "abc.jsonl"));
    expect(findTranscript(dir, "nope")).toBeNull();
    expect(findTranscript(join(dir, "missing"), "abc")).toBeNull();
  });
});
