import { expect, test } from "bun:test";
import { timedMessages } from "../../../../src/sessions/claude/segments.ts";

const usage = { input_tokens: 1, output_tokens: 1 };
const assistant = (id: string, at: string, content: unknown[]) =>
  JSON.stringify({ type: "assistant", timestamp: at, message: { id, model: "m", content, usage } });
const user = (content: unknown) =>
  JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:09.000Z", message: { content } });
const text = [{ type: "text", text: "done" }];

function read(lines: string[]) {
  return timedMessages([{ path: "t.jsonl", text: lines.join("\n") }]);
}

test("a user prompt after the last assistant message marks it prompted_after", () => {
  const out = read([assistant("m1", "2026-01-01T00:00:01.000Z", text), user("next task")]);
  expect(out.map((m) => m.prompted_after)).toEqual([true]);
});

test("a tool result after a message does not mark it", () => {
  const out = read([
    assistant("m1", "2026-01-01T00:00:01.000Z", [{ type: "tool_use", id: "t", name: "Bash" }]),
    user([{ type: "tool_result", tool_use_id: "t", content: "ok" }]),
    assistant("m2", "2026-01-01T00:00:02.000Z", text),
  ]);
  expect(out.map((m) => m.prompted_after)).toEqual([undefined, undefined]);
});

test("a prompt before a later assistant message marks only the earlier one", () => {
  const out = read([
    assistant("m1", "2026-01-01T00:00:01.000Z", text),
    user("again"),
    assistant("m2", "2026-01-01T00:00:02.000Z", text),
  ]);
  expect(out.map((m) => m.prompted_after)).toEqual([true, undefined]);
});
