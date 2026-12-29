/** Real git worktrees: two sweeps remove a clean merged Done card and keep a dirty one. */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { removeLandedWorktrees } from "../../../src/sessions/worktrees.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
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

test("a clean merged Done worktree is pruned and a dirty one stays", async () => {
  const repo = await GitRepo.create({ "a.txt": "one\n" });
  const bare = join(tempDir(), "remote.git");
  await repo.git(["init", "-q", "--bare", bare]);
  await repo.git(["remote", "add", "origin", bare]);
  await repo.git(["push", "-q", "origin", "main"]);
  const clock = new SupervisedClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const git = gitRunner({ clock, logger: new MemoryLogger(clock), env: childEnv(repo.dir, WHO) });
  let n = 0;
  const addCard = async (card: string) => {
    const path = join(repo.dir, ".devd", "worktrees", card);
    await repo.git(["worktree", "add", "-q", "-b", `devd/${card}`, path]);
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
      state_name: "Done",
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
    // The files devd and its Engineer leave in .devd/ of every worktree.
    mkdirSync(join(path, ".devd"), { recursive: true });
    for (const f of ["setup-done", "handoff.md", "junit.xml", "clean-rebase.json"])
      writeFileSync(join(path, ".devd", f), "x\n");
    return path;
  };
  const clean = await addCard("C-1");
  const dirty = await addCard("C-2");
  writeFileSync(join(dirty, "work.txt"), "unsaved\n");
  const sweep = () =>
    removeLandedWorktrees({
      store,
      git,
      clock,
      lockDir: join(tempDir(), "locks"),
      transport: undefined,
    });
  await sweep();
  await sweep();
  expect(existsSync(clean)).toBe(false);
  expect(existsSync(dirty)).toBe(true);
});
