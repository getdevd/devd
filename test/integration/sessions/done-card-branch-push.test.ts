/** The real sweep pushes a Done card's branch to the actual remote, reads it, then deletes the branch. */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { removeLandedWorktrees } from "../../../src/sessions/worktrees.ts";
import { type GitRunner, gitRunner } from "../../../src/vcs/git.ts";
import { childEnv } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WHO = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

async function fixture() {
  const repo = await GitRepo.create({ "a.txt": "one\n" });
  const bare = join(tempDir(), "remote.git");
  await repo.git(["init", "-q", "--bare", bare]);
  await repo.git(["remote", "add", "origin", bare]);
  await repo.git(["push", "-q", "origin", "main"]);
  const clock = new SupervisedClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const real = gitRunner({
    clock,
    logger: new MemoryLogger(clock),
    env: childEnv(repo.dir, WHO),
  });
  /** Every git call of the sweep, in order; each runs for real. */
  const calls: string[] = [];
  const git: GitRunner = async (req) => {
    const res = await real(req);
    if (req.args[0] === "ls-remote" && res.ok)
      calls.push(`ls-remote ${req.args.at(-1)} -> ${res.value.stdout.split(/\s+/)[0] ?? ""}`);
    else if (req.args[0] === "branch" && req.args[1] === "-D") calls.push(`delete ${req.args[2]}`);
    return res;
  };
  let n = 0;
  /** A card with a worktree and `commits` commits on its branch; a gone Engineer. */
  const addCard = async (card: string, state: string, commits: number) => {
    const path = join(repo.dir, ".devd", "worktrees", card);
    await repo.git(["worktree", "add", "-q", "-b", `devd/${card}`, path]);
    for (let i = 0; i < commits; i++) {
      writeFileSync(join(path, `${card}-${i}.txt`), `${i}\n`);
      await repo.git(["-C", path, "add", "-A"]);
      await repo.git(["-C", path, "commit", "-q", "-m", `c${i}`]);
    }
    store.upsertCard({
      card_id: CardId.parse(card),
      repo: "r",
      card_class: null,
      spawn_time: 1,
      merge_time: null,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(card),
      title: "t",
      state_id: "s",
      state_name: state,
      url: "",
      refreshed_at: 1,
    });
    store.insertSession({
      session_id: `00000000-0000-4000-8000-00000000000${n++}`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "gone",
      started_at: 1,
    });
    store.recordWorktree({
      card_id: card,
      machine: "hq",
      path,
      branch: `devd/${card}`,
      created_at: 1,
    });
    return path;
  };
  const sweep = () =>
    removeLandedWorktrees({
      store,
      git,
      clock,
      lockDir: join(tempDir(), "locks"),
      transport: undefined,
    });
  /** The tip the actual remote holds, read from the bare repository. */
  const remote = async (branch: string) => {
    const res = await repo.git(["ls-remote", bare, `refs/heads/${branch}`]);
    return res.split(/\s+/)[0] ?? "";
  };
  const local = (branch: string) => repo.git(["rev-parse", `refs/heads/${branch}`]);
  const hasBranch = async (branch: string) =>
    (await repo.git(["branch", "--list", branch])).trim() !== "";
  return { calls, repo, bare, store, addCard, sweep, remote, local, hasBranch };
}

test("a Done card's branch is deleted when the remote holds its tip, or pushed first when it does not", async () => {
  const f = await fixture();
  const held = await f.addCard("A-1", "Done", 1);
  await f.repo.git(["push", "-q", "origin", "devd/A-1"]);
  const tipOf: Record<string, string> = { "devd/A-1": await f.local("devd/A-1") };
  // A stale tracking ref is no proof: the real remote is read.
  await f.repo.git(["update-ref", "-d", "refs/remotes/origin/devd/A-1"]);
  const stale = await f.addCard("A-2", "Done", 2);
  await f.repo.git(["push", "-q", "origin", "devd/A-2~1:refs/heads/devd/A-2"]);
  const gone = await f.addCard("A-3", "Done", 1);
  rmSync(gone, { recursive: true, force: true });
  // A branch with no work beyond the default branch is also read and pushed before it goes.
  await f.addCard("A-6", "Done", 0);
  const open = await f.addCard("A-4", "In Progress", 1);
  const tips = { a2: await f.local("devd/A-2"), a3: await f.local("devd/A-3") };
  tipOf["devd/A-2"] = tips.a2;
  tipOf["devd/A-3"] = tips.a3;
  expect(await f.remote("devd/A-2")).not.toBe(tips.a2);
  expect(await f.remote("devd/A-3")).toBe("");

  const res = await f.sweep();
  expect(res.warnings).toEqual([]);
  // The remote is read, with the tip it holds shown, before each branch is deleted.
  for (const b of ["devd/A-1", "devd/A-2", "devd/A-3"]) {
    const del = f.calls.indexOf(`delete ${b}`);
    const read = f.calls.findLastIndex(
      (c, i) => i < del && c === `ls-remote refs/heads/${b} -> ${tipOf[b]}`,
    );
    expect(read).toBeGreaterThanOrEqual(0);
  }
  console.log(f.calls.join("\n"));
  expect(res.removed.sort()).toEqual(["A-1", "A-2", "A-3", "A-6"]);
  expect(await f.remote("devd/A-6")).toBe(await f.repo.git(["rev-parse", "main"]));
  expect(await f.remote("devd/A-2")).toBe(tips.a2);
  expect(await f.remote("devd/A-3")).toBe(tips.a3);
  for (const b of ["devd/A-1", "devd/A-2", "devd/A-3"]) expect(await f.hasBranch(b)).toBe(false);
  expect(existsSync(held) || existsSync(stale)).toBe(false);
  expect(f.store.worktreesOf("A-3", "hq")).toEqual([]);
  // A card that is not Done is never touched.
  expect(existsSync(open)).toBe(true);
  expect(await f.hasBranch("devd/A-4")).toBe(true);
  expect(await f.remote("devd/A-4")).toBe("");
  f.store.close();
});

test("a failed push keeps the branch and writes one event for the same tip", async () => {
  const f = await fixture();
  const hook = join(f.bare, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho refused >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const path = await f.addCard("A-5", "Done", 1);
  const events = () => f.store.eventsOfKind("worktree.branch-push-failed");

  const first = await f.sweep();
  expect(first.removed).toEqual([]);
  expect(await f.hasBranch("devd/A-5")).toBe(true);
  expect(existsSync(path)).toBe(true);
  expect(events()).toHaveLength(1);
  expect(events()[0]?.data).toMatchObject({ card: "A-5", branch: "devd/A-5" });

  await f.sweep();
  expect(events()).toHaveLength(1);
  f.store.close();
});
