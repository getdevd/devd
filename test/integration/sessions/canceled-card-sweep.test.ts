/** The real sweep removes the clean worktree of a Canceled card that never merged. */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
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

test("a Canceled card with no merge time loses its worktree; an In Progress card keeps it", async () => {
  const repo = await GitRepo.create({ "a.txt": "one\n" });
  const clock = new SupervisedClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const paths: Record<string, string> = {};
  for (const [i, [card, state]] of [
    ["A-1", "Canceled"],
    ["A-2", "In Progress"],
  ].entries()) {
    if (card === undefined || state === undefined) throw new Error("fixture");
    const path = join(repo.dir, ".devd", "worktrees", card);
    await repo.git(["worktree", "add", "-q", "-b", `devd/${card}`, path]);
    paths[card] = path;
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
      session_id: `00000000-0000-4000-8000-00000000000${i}`,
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
  }
  // The supervised clock also arms each git deadline on the real clock.
  const git = gitRunner({
    clock: clock,
    logger: new MemoryLogger(clock),
    env: childEnv(repo.dir, WHO),
  });
  const res = await removeLandedWorktrees({
    store,
    git,
    clock: clock,
    lockDir: join(tempDir(), "locks"),
    transport: undefined,
  });
  expect(res.removed).toEqual(["A-1"]);
  expect(existsSync(paths["A-1"] ?? "")).toBe(false);
  expect(existsSync(paths["A-2"] ?? "")).toBe(true);
  store.close();
});
