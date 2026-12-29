/** The roadmap eval command runs the Planner role file with `--append-system-prompt-file`. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Both tests make no child process and end in well under 20 s.
setDefaultTimeout(20_000);

const ROLE = join(REPO_ROOT, "roles", "planner.md");
const CARD = `## Goal

The api answers.

## Acceptance criteria

C1 | kind: unit | repo: api | tools: bun | assert: The api tests pass.
   run: \`bun test\`
   pass: exit code 0
   tools: bun
   repo: api
`;

type Call = { args: string[]; stdin: string };

function world(home: string) {
  const calls: Call[] = [];
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, DEVD_HOME: join(home, ".devd"), PATH: "/usr/bin:/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
    evalAgent: async (req) => {
      calls.push({ args: [...(req.args ?? [])], stdin: req.stdin ?? "" });
      mkdirSync(join(req.cwd ?? home, "..", "roadmap-cards"), { recursive: true });
      writeFileSync(join(req.cwd ?? home, "..", "roadmap-cards", "c.md"), CARD);
      return ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    },
  };
  return { calls, deps, text: () => ({ out, err }) };
}

describe("the roadmap eval runs the role file", () => {
  test("the skill folder is gone and the role file exists", () => {
    expect(existsSync(join(REPO_ROOT, "plugin", "skills", "roadmap"))).toBe(false);
    expect(existsSync(ROLE)).toBe(true);
  });

  test("eval roadmap passes --append-system-prompt-file and no --plugin-dir", async () => {
    const w = world(tempDir());
    await main(
      [
        "eval",
        "roadmap",
        "--case",
        join(REPO_ROOT, "evals", "roadmap", "cases", "one-milestone.json"),
        "--role-file",
        ROLE,
      ],
      w.deps,
    );
    expect(w.calls).toHaveLength(1);
    const args = w.calls[0]?.args ?? [];
    expect(args[args.indexOf("--append-system-prompt-file") + 1]).toBe(ROLE);
    expect(args).not.toContain("--plugin-dir");
    expect(w.calls[0]?.stdin).not.toContain("/devd-next:roadmap");
  });
});
