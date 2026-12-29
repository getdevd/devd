/** The Engineer wait rule covers every wait and names no process tool. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("the task-handle rule covers a gate, stage1 and a review, and an inbox wait", () => {
  const raw = readFileSync(writeRolePrompt(join(tempDir(), "roles"), "engineer"), "utf8");
  const lines = raw.split("\n");
  const at = lines.findIndex((l) => l.includes("This covers any wait"));
  expect(at).toBeGreaterThan(0);
  const line = lines[at] ?? "";
  const hard = lines.find((l) => l.includes("Never wait with a process search")) ?? "";
  // The line extends the task-handle instruction that comes right before it.
  const before = (lines[at] ?? "").replace(/\s+/g, " ");
  expect(before).toContain("wait on that handle and read its exit result");
  expect(line).toContain("(a gate, stage1 or a review)");
  expect(hard).toContain("never kill an inbox wait by a process-name match");
  expect(line).not.toMatch(/pgrep|pkill|\bps\b/);
});
