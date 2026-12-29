/** The missing-file check reads only path-like backticked tokens, never plain words. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { originCheck } from "../../../src/cli/spec-origin-check.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { fakeNameGit } from "../../helpers/fake-name-git.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function check(section: string) {
  const root = tempDir();
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "present.ts"), "x\n");
  const deps: Pick<CliDeps, "cwd" | "env" | "clock" | "git" | "out"> = {
    cwd: repo,
    env: { HOME: root },
    clock: new FakeClock(1),
    out: () => {},
    git: () => async (req) => {
      const out = fakeNameGit({ "src/present.ts": "x\n" })(req.args);
      return ok({ exitCode: out === null ? 128 : 0, stderr: "", stdout: out ?? "" });
    },
  };
  const config = Config.parse({ projects: { p: { repo } } });
  const text = `# c\n\n## Where the code is\n\n${section}\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n`;
  return { repo, result: await originCheck(deps, config, root, text, "p") };
}

test("plain backticked words are not missing files", async () => {
  const { result } = await check("It is `timed`, `budgeted` and `em`.");
  // Quoted values are a separate check; none of these words is a missing file.
  expect(result.refusal?.detail ?? "").not.toContain("is not in the origin default branch");
  expect(result.refusal?.detail ?? "").not.toMatch(/file `/);
});

test("a path built under the temp repo that does not exist is named", async () => {
  const { repo, result } = await check("`src/present.ts` and `src/absent-file.ts` hold it.");
  expect(repo).not.toBe("");
  expect(result.refusal?.detail).toContain("file `src/absent-file.ts` is not in the origin");
});
