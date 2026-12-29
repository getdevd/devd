import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SOURCE = readFileSync(
  join(import.meta.dir, "../../integration/cli/sessions-unreachable-clear.test.ts"),
  "utf8",
);

/** The text of the `createClaudeRunner({ ... })` call: from its name to the closing `});`. */
const runnerCall = (): string => {
  const at = SOURCE.indexOf("createClaudeRunner({");
  if (at < 0) throw new Error("no createClaudeRunner call in the rig");
  const end = SOURCE.indexOf("\n  });", at);
  return SOURCE.slice(at, end < 0 ? undefined : end);
};

describe("the sweep clear integration rig reads no host /proc", () => {
  test("its createClaudeRunner call sets procDir", () => {
    expect(runnerCall()).toMatch(/\n\s+procDir:/);
  });

  test("a failed state assertion prints the logger warnings", () => {
    const at = SOURCE.indexOf('!== "gone"');
    expect(at).toBeGreaterThan(-1);
    expect(SOURCE.slice(at, at + 300)).toContain("warnings()");
  });
});
