import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoCommand } from "../../../src/cli/repo-add.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const never = (what: string) => (): never => {
  throw new Error(`no ${what}`);
};

// The longest chain in the test: the lint command, then the test command, each capped at 2 s
// by the seeded config, so 4 s of waits plus setup stay below the 15 s test timeout.
test("repo add runs a seeded command with a spaced argument whole", async () => {
  const home = tempDir();
  const root = join(home, "clone");
  mkdirSync(join(root, ".devd"), { recursive: true });
  mkdirSync(join(root, ".git"));
  const report = '<testsuites><testsuite name="s" tests="0"/></testsuites>';
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["sh", "-c", 'printf %s "$1" > lint-arg', "sh", "a b"],
      test: ["sh", "-c", `printf '%s' '${report}' > .devd/test-report.json`],
      test_report: ".devd/test-report.json",
      default_branch: "main",
      command_timeout_ms: 2_000,
    }),
  );
  const out: string[] = [];
  const err: string[] = [];
  const code = await repoCommand(
    [
      "add",
      root,
      "--overwrite",
      "--default-branch",
      "main",
      "--policy",
      "library",
      "--setup",
      "true",
      "--lint",
      "x",
      "--test",
      "x",
      "--test-report",
      "x",
      "--targeted",
      "x",
      "--test-glob",
      "x",
    ],
    {
      clock: new FakeClock(1_000), // only stamps the report time: the gate runs its commands under the system clock
      env: { HOME: home },
      cwd: home,
      out: (t: string) => out.push(t),
      err: (t: string) => err.push(t),
      which: () => null,
      tracker: never("tracker"),
      reviewer: never("reviewer"),
      verifyResults: never("verify results"),
      runner: never("runner"),
      codeHost: never("code host"),
      git: never("git"),
      readStdin: async () => "",
      providers: never("provider"),
    },
  );
  expect(err.join("")).toBe("");
  expect(code).toBe(0);
  expect(readFileSync(join(root, "lint-arg"), "utf8")).toBe("a b");
}, 15_000);
