import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shipDeadlineMs } from "../../../src/cli/ship.ts";
import { err, ok } from "../../../src/core/result.ts";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Hook = "executable" | "not-executable" | "none";

/**
 * A repo directory with a `.devd/config.json` and, when asked, a pre-push hook file. The git
 * double answers the three `rev-parse` questions from that directory and records each call.
 */
function repo(hook: Hook, commandTimeoutMs?: number) {
  const root = tempDir("devd-ship-deadline-");
  const common = join(root, ".git");
  const hookPath = join(common, "hooks", "pre-push");
  mkdirSync(join(common, "hooks"), { recursive: true });
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["sh", "-c", "exit 0"],
      test: ["sh", "-c", "exit 0"],
      test_report: ".devd/junit.xml",
      ...(commandTimeoutMs === undefined ? {} : { command_timeout_ms: commandTimeoutMs }),
    }),
  );
  if (hook !== "none") {
    writeFileSync(hookPath, "#!/bin/sh\nexit 0\n");
    chmodSync(hookPath, hook === "executable" ? 0o755 : 0o644);
  }
  const calls: string[][] = [];
  const git: GitRunner = (req) => {
    calls.push([...req.args]);
    expect(req.cwd).toBe(root);
    expect(req.args[0]).toBe("rev-parse");
    const answer = req.args.includes("--git-path")
      ? hookPath
      : req.args.includes("--show-toplevel")
        ? root
        : req.args.includes("--git-common-dir")
          ? common
          : null;
    if (answer === null) return Promise.resolve(err(`unexpected git ${req.args.join(" ")}`));
    return Promise.resolve(ok({ exitCode: 0, stdout: `${answer}\n`, stderr: "" }));
  };
  return { root, git, calls };
}

describe("shipDeadlineMs", () => {
  test("an executable pre-push hook and no --timeout give the repo command time", async () => {
    const r = repo("executable", 2_700_000);
    expect(await shipDeadlineMs(r.git, r.root, undefined)).toBe(2_700_000);
    expect(r.calls[0]).toEqual([
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "hooks/pre-push",
    ]);
  });

  test("a repo command time over one hour is cut to one hour", async () => {
    const r = repo("executable", 7_200_000);
    expect(await shipDeadlineMs(r.git, r.root, undefined)).toBe(3_600_000);
  });

  test("no hook file gives the 90 s default", async () => {
    const r = repo("none", 2_700_000);
    expect(await shipDeadlineMs(r.git, r.root, undefined)).toBe(90_000);
    expect(SHIP_DEADLINE_MS).toBe(90_000);
  });

  test("a hook file that is not executable gives the 90 s default", async () => {
    const r = repo("not-executable", 2_700_000);
    expect(await shipDeadlineMs(r.git, r.root, undefined)).toBe(90_000);
  });

  test("a given --timeout is used as it is, and git is not asked", async () => {
    const r = repo("executable", 2_700_000);
    expect(await shipDeadlineMs(r.git, r.root, 45)).toBe(45_000);
    expect(r.calls).toEqual([]);
  });

  test("a failing rev-parse gives the 90 s default", async () => {
    const r = repo("executable", 2_700_000);
    const exits: GitRunner = () =>
      Promise.resolve(ok({ exitCode: 128, stdout: "", stderr: "fatal: not a git repository" }));
    expect(await shipDeadlineMs(exits, r.root, undefined)).toBe(90_000);
    const cannotRun: GitRunner = () => Promise.resolve(err("git rev-parse timed out"));
    expect(await shipDeadlineMs(cannotRun, r.root, undefined)).toBe(90_000);
  });

  test("a failing rev-parse after the hook was found gives the 90 s default", async () => {
    const r = repo("executable", 2_700_000);
    const git: GitRunner = (req) =>
      req.args.includes("--git-path")
        ? r.git(req)
        : Promise.resolve(ok({ exitCode: 128, stdout: "", stderr: "fatal" }));
    expect(await shipDeadlineMs(git, r.root, undefined)).toBe(90_000);
  });
});
