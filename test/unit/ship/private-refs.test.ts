import { describe, expect, test } from "bun:test";
import { findPrivateReference } from "../../../src/ship/private-refs.ts";

const scan = (text: string, name = "commit message") =>
  findPrivateReference([{ name, text }], { teams: ["MOX"] });

describe("private reference scan", () => {
  test.each([
    ["a tool as the source", "Suggested by OpenAI tooling"],
    ["a tool prompt as the source", "Ported from the codex prompt"],
    ["help from a tool", "Written with help from Claude."],
    ["a reviewer request", "Reviewer asked for this"],
    ["work done with a tool", "Implemented with Claude"],
    ["a tool suggestion", "Claude suggested this fix"],
    ["review provenance", "Address the review findings"],
    ["a review round", "Fix round 2 of 3"],
    ["a tracker id of the team", "Part of MOX-826"],
    ["a session id", "session 0b5c7a52-4f0e-4c55-9a51-4f4a0c4b9e10"],
    ["a local path", "Copied from /home/someone/work/x"],
    ["the devd home", "Reads ~/.devd/poll.env"],
    ["an attribution trailer", "Co-Authored-By: Someone <a@example.invalid>"],
    ["a generated-with line", "Generated with a helper"],
    ["a robot mark", "🤖 made this"],
  ])("%s is a hit", (_name, line) => {
    const hit = scan(`Add the parser\n\n${line}`);
    expect(hit).toEqual({ source: "commit message", line: 3, text: line });
  });

  test.each([
    "Add the parser",
    "Support UTF-8 and SHA-256 names",
    "Keep ISO-8601 dates",
    "Review the schema version on open",
    "Refuse a path outside the repo",
    "Real run, Vertex gemini-2.5-flash only, no fal: both cases pass, 0.04 USD.",
    "Require codex in devd doctor only when review_tool is codex",
    "Tell the spec reviewer the whole touch list is fact it must not judge",
    "review rounds go from 4 to 10",
  ])("%s is not a hit", (line) => {
    expect(scan(line)).toBeNull();
  });

  test("the first hit names its source and 1-based line", () => {
    const hit = findPrivateReference(
      [
        { name: "commit message", text: "Add the parser\n\nKeeps dates." },
        { name: "tracker text", text: "Parser\nSee MOX-12\nAlso claude" },
      ],
      { teams: ["MOX"] },
    );
    expect(hit).toEqual({ source: "tracker text", line: 2, text: "See MOX-12" });
  });
});
