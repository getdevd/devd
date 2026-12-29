import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ok } from "../../../src/core/result.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The code under test is loaded inside the test, so a base without it fails by assertion.
const lib = await import("../../../src/ship/ship.ts").catch(() => null);

test("biome format leaves the record markCleanRebase writes unchanged", async () => {
  expect(lib?.markCleanRebase).toBeDefined();
  if (!lib?.markCleanRebase) throw new Error("the writer is missing");
  const root = tempDir();
  const git = { root, revParse: async () => ok("headB") };
  const res = await lib.markCleanRebase({ req: { card: "C-1" }, git }, "treeA");
  expect(res.ok).toBe(true);
  const text = readFileSync(join(root, ".devd/clean-rebase.json"), "utf8");
  const run = await exec({
    // The launcher script runs under the test runner itself: a `node` found on PATH may be a version-manager shim that needs the real HOME.
    cmd: process.execPath,
    // A path outside `.devd/`: a checkout may exclude that folder, and biome then skips the file.
    args: [
      join(REPO_ROOT, "node_modules/@biomejs/biome/bin/biome"),
      "format",
      "--stdin-file-path=clean-rebase.json",
    ],
    purpose: "format the clean-rebase record",
    // hygiene-allow real-deadline: biome ends in well under a second; the deadline only cuts a hung child.
    timeoutMs: 15_000,
    cwd: REPO_ROOT,
    stdin: text,
  });
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toBe(text);
});
