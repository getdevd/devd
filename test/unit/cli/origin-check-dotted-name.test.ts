/** A dotted name is a file only when the origin trees hold a file with the same ending. */
import { expect, test } from "bun:test";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { originRefusal } from "../../../src/cli/spec-origin-check.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { fakeNameGit } from "../../helpers/fake-name-git.ts";

const FILES: Record<string, string> = {
  "src/a.ts": "emit(review.call);\n",
  "docs/readme.md": "x\n",
};

async function refusal(...cited: string[]): Promise<string | null> {
  const config = Config.parse({ projects: { p: { repo: "/w/a" } } });
  const deps: Pick<CliDeps, "cwd" | "env" | "clock" | "git" | "out"> = {
    cwd: "/w/a",
    env: {},
    clock: new FakeClock(1),
    out: () => {},
    git: () => async (req) => {
      const stdout = fakeNameGit(FILES)(req.args);
      return ok({ exitCode: stdout === null ? 128 : 0, stdout: stdout ?? "", stderr: "" });
    },
  };
  const text = `# card\n\n## Where the code is\n\n\`src/a.ts\`: ${cited.map((c) => `\`${c}\``).join(", ")}\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n`;
  const r = await originRefusal(deps, config, "/h", text, "p");
  return r === null ? null : JSON.stringify(r);
}

test("a dotted name with no file of that ending is a value that the cited file holds", async () => {
  expect(await refusal("review.call")).toBeNull();
});

test("a dotted name that the cited file lacks is a missing value", async () => {
  const r = await refusal("gone.event");
  expect(r).toContain("value `gone.event` is not in");
});

test("a dotted name with an ending of the tree is a missing file", async () => {
  const r = await refusal("absent.ts");
  expect(r).toContain("file `absent.ts` is not in the origin default branch");
});

test("a name with a slash stays a file", async () => {
  const r = await refusal("docs/gone.event");
  expect(r).toContain("file `docs/gone.event` is not in the origin default branch");
});

test("a name with a slash and a line number stays a file", async () => {
  const r = await refusal("./gone.event:12");
  expect(r).toContain("file `gone.event` is not in the origin default branch");
});
