/**
 * A card that landed as a squash moves to another machine, also when the worker keeps the
 * repository at another path than HQ: the push names the repository by its key.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { createRelocator, landedHeadsOf } from "../../../src/sessions/relocate.ts";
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
/** Longest run of one git command, and most commands one case may run. */
const CMD_MS = 2_000;
const MAX_CMDS = 30;
/** The case deadline is the sum of the command deadlines, plus time to clean up. */
const TEST_MS = CMD_MS * MAX_CMDS + 3_000;
let ran = 0;
const home = tempDir();
const git: GitRunner = async ({ cwd, args, timeoutMs }) => {
  ran += 1;
  if (ran > MAX_CMDS) throw new Error("more git commands than the case deadline covers");
  const r = await exec({
    cmd: "git",
    args: [...args],
    purpose: "test: relocate git",
    timeoutMs: Math.min(timeoutMs, CMD_MS),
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

/** The landed card: HQ config holds the repository at `target`; the push names a worker path. */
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

  const opened = Store.open(join(root, "d.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.appendEvent("ship.pushed", {
    card: "C-1",
    commit: pushed,
    branch: "devd/C-1",
    repo: "/worker/queue-repos/main",
    repo_key: "main",
  });
  store.appendEvent("card.landed", { card: "C-1", seq: 1, commit: tip, repos: [] });
  const config: Config = {
    projects: { p1: { repo: target, repos: { main: { path: target } } } },
  };
  const row = { ...rowOf(old), repo_key: "main" };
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
    landedHeads: (r) => landedHeadsOf(store, config, r),
    cardText: () => ok({ connection: "c", title: "t", description: "d" }),
  });
  const remote = async () => (await sh(root, "ls-remote", origin, "devd/C-1")).split("\t")[0];
  return { root, origin, target, old, row, pushed, tip, relocator, remote, worker };
}

test(
  "a worker path that differs from the HQ path still replaces the landed branch",
  async () => {
    ran = 0;
    const w = await landed();
    const res = await w.relocator.start(w.row, { machine: "hq", repoPath: w.target }, "go");
    expect(res.ok).toBe(true);
    expect(await w.remote()).toBe(w.tip);
    expect(await sh(join(w.target, ".devd/worktrees/C-1"), "rev-parse", "HEAD")).toBe(w.tip);
  },
  TEST_MS,
);

test(
  "a commit on origin that never landed refuses and stays on origin",
  async () => {
    ran = 0;
    const w = await landed();
    const other = join(w.root, "other");
    await sh(w.root, "clone", "-q", w.origin, other);
    await sh(other, "checkout", "-q", "devd/C-1");
    await sh(other, "commit", "-q", "--allow-empty", "-m", "more");
    await sh(other, "push", "-q", "origin", "devd/C-1");
    const more = await sh(other, "rev-parse", "HEAD");
    const res = await w.relocator.start(w.row, { machine: "hq", repoPath: w.target }, "go");
    expect(res.ok).toBe(false);
    expect(await w.remote()).toBe(more);
    expect(w.worker.starts).toHaveLength(0);
  },
  TEST_MS,
);
