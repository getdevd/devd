/** The origin check expands a `~/` repo with the HOME of the caller, as the `Repo:` lines do. */
import { expect, test } from "bun:test";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { originRefusal } from "../../../src/cli/spec-origin-check.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { fakeNameGit } from "../../helpers/fake-name-git.ts";

test("a ~/ project repo is read under the injected HOME", async () => {
  let out = "";
  const deps: Pick<CliDeps, "cwd" | "env" | "clock" | "git" | "out"> = {
    cwd: "/elsewhere",
    env: { HOME: "/h" },
    clock: new FakeClock(1),
    out: (t) => {
      out += t;
    },
    git: () => async (req) => {
      const files = req.cwd === "/h/a" ? { "src/x.ts": "x\n" } : null;
      const stdout = files === null ? null : fakeNameGit(files)(req.args);
      return ok({ exitCode: stdout === null ? 128 : 0, stderr: "", stdout: stdout ?? "" });
    },
  };
  const config = Config.parse({ projects: { p: { repo: "~/a" } } });
  const text =
    "# c\n\n## Where the code is\n\n`src/x.ts`\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n";
  expect(await originRefusal(deps, config, "/h", text, "p")).toBeNull();
  expect(out).toContain("origin check: p /h/a ");
});
