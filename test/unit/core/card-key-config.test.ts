/** A Linear workspace names a namespace, so the loader refuses a name that cannot be one. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config.ts";
import { cardKey, parseCardKey } from "../../../src/core/ids.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

function load(workspace: string) {
  const path = join(tempDir(), "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: {
        c: { kind: "linear", workspace, team: "AGX", api_key_env: "KEY", states },
      },
      projects: { p: { repo: "/repo/p", connection: "c" } },
    }),
  );
  return loadConfig(path);
}

test("a workspace that cannot be a namespace is refused at load", () => {
  for (const bad of ["Acmeco AI", "a_b", "unresolved", "file-x", "x".repeat(41)])
    expect(load(bad).ok).toBe(false);
  expect(load("lower-workspace").ok).toBe(true);
});

test("a key splits back into its namespace and id", () => {
  const key = cardKey("lower-workspace", "AGX-4");
  expect(parseCardKey(key)).toEqual({ namespace: "lower-workspace", id: "AGX-4" });
});
