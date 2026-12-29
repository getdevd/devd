import { describe, expect, test } from "bun:test";
import * as events from "../../../src/gates/review/codex-events.ts";

const line = (o: unknown) => JSON.stringify(o);
const errorLine = (message: string) => line({ type: "error", message });

describe("forbiddenCall reads structured events only", () => {
  test("an error event and a turn.failed event with the prefix count", () => {
    expect(events.forbiddenCall).toBeDefined();
    expect(events.forbiddenCall(errorLine("unsupported call: exec"))).toEqual({
      reason: "forbidden tool call",
      event_type: "error",
      tool: "exec",
    });
    expect(
      events.forbiddenCall(
        line({ type: "turn.failed", error: { message: "unsupported call: exec" } }),
      ),
    ).toEqual({ reason: "forbidden tool call", event_type: "turn.failed", tool: "exec" });
  });

  test("quoted text, other messages, unknown types and bad lines do not count", () => {
    expect(events.forbiddenCall).toBeDefined();
    const none = [
      line({
        type: "item.completed",
        item: { type: "agent_message", text: "unsupported call: exec" },
      }),
      errorLine("rate limited: unsupported call: exec"),
      errorLine("rate limited"),
      line({ type: "turn.failed", error: { message: "rate limited" } }),
      line({ type: "mystery", message: "unsupported call: exec" }),
      "unsupported call: exec",
    ];
    for (const l of none) expect(events.forbiddenCall(l)).toBeNull();
  });

  test("the tool is an exact allowlisted name, else unknown", () => {
    expect(events.forbiddenCall).toBeDefined();
    const tool = (message: string) => events.forbiddenCall(errorLine(message))?.tool;
    for (const name of ["exec", "shell", "apply_patch", "read_file"]) {
      expect(tool(`unsupported call: ${name}`)).toBe(name);
    }
    expect(tool("unsupported call: exec-secret")).toBe("unknown");
    expect(tool("unsupported call: exec ")).toBe("unknown");
    expect(tool("unsupported call:  exec")).toBe("unknown");
    expect(tool("unsupported call: ")).toBe("unknown");
    expect(tool("unsupported call:")).toBe("unknown");
    expect(tool("unsupported call:exec")).toBe("unknown");
    expect(tool("unsupported call: sk-test-123")).toBe("unknown");
  });

  test("the record never holds the message text", () => {
    expect(events.forbiddenCall).toBeDefined();
    const found = events.forbiddenCall(errorLine("unsupported call: exec key=sk-test-123"));
    expect(found).not.toBeNull();
    expect(JSON.stringify(found)).not.toContain("sk-test-123");
    if (found !== null) expect(events.describeForbidden(found)).not.toContain("sk-test-123");
  });
});
