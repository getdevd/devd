import { expect, test } from "bun:test";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";

// Loaded here so a base without the check fails by assertion, not by a load error.
const names = await import("../../../src/cli/review-spec-names.ts").catch(() => null);

test("the real devd repo: a missing name is found fast with the nearest match", async () => {
  expect(names?.nameCheck).toBeDefined();
  const run = async (args: readonly string[], limitMs: number) => {
    const r = await exec({
      cmd: "git",
      purpose: "name check",
      args: [...args],
      cwd: REPO_ROOT,
      timeoutMs: limitMs,
    });
    const done = r.exitCode === 0 || r.exitCode === 1;
    return { out: done ? r.stdout : null, slow: r.timedOut };
  };
  // Built at run time so the missing name never appears in the repo as a whole word.
  const missing = ["touch", "Linez"].join("");
  const text = `Edit \`src/cli/review-spec.ts\` and call \`${missing}()\`.\n`;
  // Pinned to HEAD: this bare-env git has no credentials for the fetch of an unpinned check.
  const r = await names?.nameCheck(text, run, 5000, undefined, "HEAD");
  expect(r?.skipped).toBeNull();
  expect(r?.findings).toHaveLength(1);
  expect(r?.findings[0]).toContain(missing);
  expect(r?.found).toContain("src/cli/review-spec.ts");
  expect(r?.ms).toBeLessThan(5000);
});
