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

/**
 * A card that landed as a squash: origin holds the pre-squash head `pushed` on the card
 * branch, and the old worktree's branch was set to the default branch tip `tip`.
 */
async function landed() {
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
  await sh(old, "push", "-q", "origin", "devd/C-1");
  const pushed = await sh(old, "rev-parse", "HEAD");
  await sh(clone, "commit", "-q", "--allow-empty", "-m", "squash of work");
  await sh(clone, "push", "-q", "origin", "main");
  await sh(old, "reset", "-q", "--hard", "main");
  const tip = await sh(old, "rev-parse", "HEAD");
  const worker = fakeWorker([startedReply({ cwd: join(target, ".devd/worktrees/C-1") })]);
  const relocator = (landedHead: string | null) =>
    createRelocator({
      machines: {},
      transport: {
        exec: async () => {
          throw new Error("no transport");
        },
      },
      worker,
      git,
      version: "1",
      landedHeads: () => (landedHead === null ? [] : [landedHead]),
      cardText: () => ok({ connection: "c", title: "t", description: "d" }),
    });
  const remote = async () => (await sh(root, "ls-remote", origin, "devd/C-1")).split("\t")[0];
  return { root, origin, target, old, pushed, tip, relocator, remote, worker };
}

test("origin at the landed head is replaced with a lease and the worktree is at the tip", async () => {
  const w = await landed();
  const res = await w
    .relocator(w.pushed)
    .start(rowOf(w.old), { machine: "hq", repoPath: w.target }, "go");
  expect(res.ok).toBe(true);
  expect(await w.remote()).toBe(w.tip);
  expect(await sh(join(w.target, ".devd/worktrees/C-1"), "rev-parse", "HEAD")).toBe(w.tip);
});

test("one more commit on origin refuses with one line and changes nothing", async () => {
  const w = await landed();
  const other = join(w.root, "other");
  await sh(w.root, "clone", "-q", w.origin, other);
  await sh(other, "checkout", "-q", "devd/C-1");
  await sh(other, "commit", "-q", "--allow-empty", "-m", "more");
  await sh(other, "push", "-q", "origin", "devd/C-1");
  const more = await sh(other, "rev-parse", "HEAD");
  const res = await w
    .relocator(w.pushed)
    .start(rowOf(w.old), { machine: "hq", repoPath: w.target }, "go");
  expect(res.ok).toBe(false);
  if (res.ok) return;
  expect(res.error.split("\n")).toHaveLength(1);
  expect(res.error).toContain("[rejected]");
  expect(await w.remote()).toBe(more);
  expect(w.worker.starts).toHaveLength(0);
});

test("a pushed head with no landing after it refuses and changes nothing", async () => {
  const w = await landed();
  const res = await w
    .relocator(null)
    .start(rowOf(w.old), { machine: "hq", repoPath: w.target }, "go");
  expect(res.ok).toBe(false);
  if (res.ok) return;
  expect(res.error.split("\n")).toHaveLength(1);
  expect(await w.remote()).toBe(w.pushed);
});
