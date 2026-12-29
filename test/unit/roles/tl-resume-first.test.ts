import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

test("one bullet of tl-reference.md tells the TL to resume stuck, blocked and stopped idle Engineers first", () => {
  const text = readFileSync(join(REPO_ROOT, "roles", "tl-reference.md"), "utf8");
  const needed = [
    "stuck",
    "blocked",
    "stopped idle",
    "In Progress",
    "on In Progress cards first",
    "devd resume eng:<card> --message",
  ];
  const bullets = text.split("\n").filter((l) => l.startsWith("- "));
  expect(bullets.some((b) => needed.every((n) => b.includes(n)))).toBe(true);
});
