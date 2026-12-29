/** The EM's tick.error rule: its text, its command and its sync with the written prompt. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const text = readFileSync(join(REPO_ROOT, "roles", "em.md"), "utf8");
const rule = text.split("\n").find((l) => l.includes("`tick.error` counts")) ?? "";

/** The CLI usage text, printed by `devd --help`. */
async function usage(): Promise<string> {
  let out = "";
  const never = (what: string) => () => {
    throw new Error(`these calls never reach ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: {},
    cwd: "/nowhere",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
  };
  await main(["--help"], deps);
  return out;
}

describe("EM tick.error rule", () => {
  test("names tick.error, both windows, urgent and first in line", () => {
    expect(rule).not.toBe("");
    for (const word of ["tick.error", "15 minute", "60 minutes", "urgent", "first in line"])
      expect(rule).toContain(word);
  });

  test("the EM role text built into the binary is the whole of roles/em.md", () => {
    const path = writeRolePrompt(tempDir("em-rule-"), "em");
    // The prompt is the embedded role text, the persona section, then the shared autonomy section.
    const autonomy = readFileSync(join(REPO_ROOT, "roles", "autonomy.md"), "utf8");
    const prompt = readFileSync(path, "utf8");
    expect(
      prompt.endsWith(
        `\n\n${autonomy}\n${readFileSync(join(REPO_ROOT, "roles", "environment-recovery.md"), "utf8")}`,
      ),
    ).toBe(true);
    expect(prompt.startsWith(`${text}\n## Who you are\n\n`)).toBe(true);
  });

  test("the command it names is a listed devd subcommand", async () => {
    const listed = (await usage()).split("\n").map((l) => /^ {2}([a-z][a-z-]*)\b/.exec(l)?.[1]);
    const names = [...rule.matchAll(/`devd ([a-z][a-z-]*)/g)].map((m) => m[1]);
    expect(names).toContain("events");
    for (const n of names) expect(listed).toContain(n);
  });

  test("files one card per rise, not one per error", () => {
    expect(rule).toContain("one urgent card");
    expect(rule).toContain("for that rise, not one per error");
  });
});
