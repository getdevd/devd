/** The files cleaned of owner identifiers still parse in their format. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

describe("cleaned files", () => {
  test("each json and jsonl file still parses", () => {
    for (const f of [
      ".claude-plugin/marketplace.json",
      "plugin/.claude-plugin/plugin.json",
      "evals/roles/seed/42-install-no-sudo/case.json",
    ])
      expect(() => JSON.parse(readFileSync(join(REPO_ROOT, f), "utf8"))).not.toThrow();
  });
});
