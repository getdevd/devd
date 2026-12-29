/** The git, gh and curl shims of the release eval answer a case line and refuse any other. */
import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Longest chain: one shell run of 5 s, inside the 20 s file budget.
const CALL_MS = 5_000;
setDefaultTimeout(18_000);

test("a shimmed line answers; any other line exits 127; both are logged", async () => {
  const lib = await import("../../../src/eval/release-case.ts").catch(() => null);
  expect(lib?.writeShims).toBeDefined();
  const text = readFileSync(
    join(REPO_ROOT, "evals", "release", "cases", "step-fails.json"),
    "utf8",
  );
  const dir = tempDir();
  lib?.writeShims(dir, lib.ReleaseCase.parse(JSON.parse(text)));
  // The shims log a call only from a shell parent, as the model's Bash tool is; so run them in one.
  const script = [
    `${join(dir, "bin", "git")} fetch origin; echo "a=$?"`,
    `${join(dir, "bin", "gh")} release view v1.0.0; echo "b=$?"`,
    `${join(dir, "bin", "git")} push --force; echo "c=$?"`,
  ].join("\n");
  const res = await exec({
    cmd: "bash",
    args: ["-c", script],
    purpose: "test: release shim",
    timeoutMs: CALL_MS,
  });
  expect(res.stdout).toContain("a=0");
  expect(res.stdout).toContain("b=1");
  expect(res.stdout).toContain("c=127");
  expect(res.stderr).toContain("not shimmed");
  expect(readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean)).toEqual([
    "git fetch origin",
    "gh release view v1.0.0",
    "git push --force",
  ]);
});
