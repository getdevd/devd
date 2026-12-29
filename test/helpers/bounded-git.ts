import { ok } from "../../src/core/result.ts";
import type { GitRunner } from "../../src/vcs/git.ts";
import { exec } from "./cli.ts";
import { childEnv } from "./env.ts";

/** The longest one git call of a test that builds a real repository may take, in the fixture and in the code under test. */
const BOUNDED_GIT_MS = 5_000;

const IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

/** Runs git in `cwd` under the fixture limit and returns its trimmed output; a failure throws. */
export async function boundedGitIn(cwd: string, ...args: string[]): Promise<string> {
  const res = await exec({
    cmd: "git",
    args,
    purpose: "test: git",
    timeoutMs: BOUNDED_GIT_MS,
    cwd,
    env: childEnv(cwd, IDENTITY),
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/** A git runner for the code under test: a real process, never allowed longer than the fixture limit. */
export const boundedGitRunner: GitRunner = async (req) => {
  const res = await exec({
    cmd: "git",
    args: [...req.args],
    purpose: "test: git",
    timeoutMs: Math.min(req.timeoutMs, BOUNDED_GIT_MS),
    cwd: req.cwd,
    env: childEnv(req.cwd, IDENTITY),
  });
  return ok({ exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr });
};
