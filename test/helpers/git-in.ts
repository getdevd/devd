import { ok } from "../../src/core/result.ts";
import type { GitRunner } from "../../src/vcs/git.ts";
import { exec } from "./cli.ts";
import { childEnv } from "./env.ts";

const IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

/** Runs git in `cwd` and returns its trimmed output; a failure throws. */
export async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const res = await exec({
    cmd: "git",
    args,
    purpose: "test: git",
    timeoutMs: 30_000,
    cwd,
    env: childEnv(cwd, IDENTITY),
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/** A git runner for `ctx.life.git`: a failed command is an exit code, not a throw. */
export const gitRunnerIn: GitRunner = async (req) => {
  const res = await exec({
    cmd: "git",
    args: [...req.args],
    purpose: "test: git",
    timeoutMs: req.timeoutMs,
    cwd: req.cwd,
    env: childEnv(req.cwd, IDENTITY),
  });
  return ok({ exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr });
};
