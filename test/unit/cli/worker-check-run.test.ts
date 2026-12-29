import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Runs `devd worker check-run` with one request on stdin, as HQ's channel does. */
async function ask(request: object, exitCode: number) {
  const home = tempDir("worker-check-run-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5" }),
  );
  const out: string[] = [];
  const seen: RunRequest[] = [];
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(10_000_000),
    env: { HOME: home },
    cwd: home,
    out: (t) => out.push(t),
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => JSON.stringify(request),
    exec: async (req) => {
      seen.push(req);
      return ok({
        pid: 1,
        exitCode,
        signal: null,
        timedOut: false,
        stdout: "secret-output",
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    },
  };
  const code = await main(["worker", "check-run"], deps);
  return { code, out: out.join(""), seen };
}

describe("devd worker check-run", () => {
  test("runs the command and gives its exit code, never its output", async () => {
    const r = await ask({ command: "test -f /x" }, 1);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ result: "ok", exit: 1, timed_out: false });
    expect(r.out).not.toContain("secret-output");
    expect(r.seen[0]).toMatchObject({ cmd: "sh", args: ["-c", "test -f /x"] });
  });
});
