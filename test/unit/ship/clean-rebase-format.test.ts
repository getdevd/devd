import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ok } from "../../../src/core/result.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The code under test is loaded inside the test, so a base without it fails by assertion.
const lib = await import("../../../src/ship/ship.ts").catch(() => null);

test("markCleanRebase writes indented JSON with a final newline", async () => {
  expect(lib?.markCleanRebase).toBeDefined();
  if (!lib?.markCleanRebase) throw new Error("the writer is missing");
  const root = tempDir();
  const git = { root, revParse: async () => ok("headB") };
  const res = await lib.markCleanRebase({ req: { card: "C-1" }, git }, "treeA");
  expect(res.ok).toBe(true);
  const text = readFileSync(join(root, ".devd/clean-rebase.json"), "utf8");
  expect(text).toBe('{\n  "from_tree": "treeA",\n  "to_head": "headB"\n}\n');
  expect(JSON.parse(text)).toEqual({ from_tree: "treeA", to_head: "headB" });
});
