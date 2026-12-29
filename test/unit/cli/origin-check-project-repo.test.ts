/** The origin check of a card with no Repo line reads the project's checkouts, not the caller's folder. */
import { expect, test } from "bun:test";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { originRefusal } from "../../../src/cli/spec-origin-check.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { fakeNameGit } from "../../helpers/fake-name-git.ts";

const FILES: Record<string, Record<string, string>> = {
  "/w/a": { "src/only-a.ts": "export const a = 1;\n" },
  "/w/b": { "src/only-b.ts": "export const b = 1;\n" },
};

function run(config: Config, text: string, cwd: string) {
  let out = "";
  const deps: Pick<CliDeps, "cwd" | "env" | "clock" | "git" | "out"> = {
    cwd,
    env: {},
    clock: new FakeClock(1),
    out: (t) => {
      out += t;
    },
    git: () => async (req) => {
      const files = FILES[req.cwd];
      const stdout = files === undefined ? null : fakeNameGit(files)(req.args);
      return ok({ exitCode: stdout === null ? 128 : 0, stdout: stdout ?? "", stderr: "" });
    },
  };
  return originRefusal(deps, config, "/h", text, "p").then((refusal) => ({
    refusal,
    out: () => out,
  }));
}

const card = (...cited: string[]) =>
  `# card\n\n## Where the code is\n\n${cited.map((c) => `\`${c}\``).join(", ")}\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n`;

test("the repo of the project is read though the caller stands in another checkout", async () => {
  const config = Config.parse({ projects: { p: { repo: "/w/a" } } });
  const r = await run(config, card("src/only-a.ts"), "/w/b");
  expect(r.refusal).toBeNull();
  expect(r.out()).toContain("origin check: p /w/a deadbeef");
});

test("with a repos map, a name neither origin holds is refused and each checkout is named", async () => {
  const config = Config.parse({
    projects: { p: { repo: "/w/a", repos: { a: { path: "/w/a" }, b: { path: "/w/b" } } } },
  });
  const r = await run(config, card("src/nowhere.ts"), "/w/a");
  expect(r.refusal).not.toBeNull();
  expect(r.out()).toContain("origin check: a /w/a deadbeef");
  expect(r.out()).toContain("origin check: b /w/b deadbeef");
});
