import { expect, test } from "bun:test";
import { join } from "node:path";
import { ok } from "../../../src/core/result.ts";
import { createRelocator } from "../../../src/sessions/relocate.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { rowOf } from "../../unit/sessions/relocate-push-row.ts";

const ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};
const home = tempDir();

/** Real git on temp repositories: the old worktree's commit reaches origin, then the move starts. */
const git: GitRunner = async ({ cwd, args, timeoutMs }) => {
  const r = await exec({
    cmd: "git",
    args: [...args],
    purpose: "test: relocate git",
    timeoutMs,
    cwd,
    env: childEnv(home, ENV),
  });
  return ok({ exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr });
};
const sh = async (cwd: string, ...args: string[]) => {
  const r = await git({ cwd, args, timeoutMs: 30_000 }); // hygiene-allow real-deadline: a local git command
  if (!r.ok || r.value.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return r.value.stdout.trim();
};

test("a branch that exists only in the old worktree reaches origin, then the move starts", async () => {
  const root = tempDir();
  const origin = join(root, "origin.git");
  const clone = join(root, "clone");
  const target = join(root, "target");
  await sh(root, "init", "-q", "--bare", "-b", "main", origin);
  await sh(root, "clone", "-q", origin, clone);
  await sh(clone, "commit", "-q", "--allow-empty", "-m", "base");
  await sh(clone, "push", "-q", "origin", "main");
  await sh(root, "clone", "-q", origin, target);
  const old = join(clone, ".devd", "worktrees", "C-1");
  await sh(clone, "worktree", "add", "-q", "-b", "devd/C-1", old);
  await sh(old, "commit", "-q", "--allow-empty", "-m", "work");
  expect(await sh(root, "ls-remote", origin, "devd/C-1")).toBe("");

  const worker = fakeWorker([startedReply({ cwd: join(target, ".devd/worktrees/C-1") })]);
  const relocator = createRelocator({
    machines: {},
    transport: {
      exec: async () => {
        throw new Error("no transport");
      },
    },
    worker,
    git,
    version: "1",
    cardText: () => ok({ connection: "c", title: "t", description: "d" }),
  });
  const row = rowOf(old);
  const res = await relocator.start(row, { machine: "hq", repoPath: target }, "go");
  expect(res.ok).toBe(true);
  expect((await sh(root, "ls-remote", origin, "devd/C-1")).split("\t")[0]).toBe(
    await sh(old, "rev-parse", "HEAD"),
  );
  expect(await sh(join(target, ".devd/worktrees/C-1"), "rev-parse", "HEAD")).toBe(
    await sh(old, "rev-parse", "HEAD"),
  );
  expect(worker.starts).toHaveLength(1);
  expect((await relocator.oldWork(row)).join("\n")).not.toContain("unpushed");
});
