/** A failed verdict sends the Engineer back into its kept worktree, on the default branch tip. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HQ_MACHINE } from "../../../src/core/config.ts";
import { boundedGitIn, boundedGitRunner } from "../../helpers/bounded-git.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const gitIn = boundedGitIn;

/** The kept worktree of A-1 at origin's main, and one more commit on origin's main after it. */
async function kept() {
  const w = world(undefined, undefined, boundedGitRunner);
  const dir = tempDir("devd-sendback-");
  const origin = join(dir, "origin.git");
  const repo = join(dir, "repo");
  const other = join(dir, "other");
  await gitIn(dir, "init", "-q", "--bare", "-b", "main", origin);
  await gitIn(dir, "clone", "-q", origin, repo);
  writeFileSync(join(repo, "a.txt"), "a\n");
  await gitIn(repo, "add", ".");
  await gitIn(repo, "commit", "-q", "-m", "init");
  await gitIn(repo, "push", "-q", "origin", "HEAD:main");
  const path = join(repo, ".devd", "worktrees", "A-1");
  mkdirSync(join(repo, ".devd", "worktrees"), { recursive: true });
  await gitIn(repo, "worktree", "add", "-q", "-b", "devd/A-1", path, "main");
  w.store.recordWorktree({
    card_id: "A-1",
    machine: HQ_MACHINE,
    path,
    branch: "devd/A-1",
    created_at: 1,
  });
  await gitIn(dir, "clone", "-q", origin, other);
  writeFileSync(join(other, "b.txt"), "b\n");
  await gitIn(other, "add", ".");
  await gitIn(other, "commit", "-q", "-m", "later work");
  await gitIn(other, "push", "-q", "origin", "HEAD:main");
  const tip = await gitIn(other, "rev-parse", "HEAD");
  w.engineer();
  w.land(C1);
  await w.run();
  w.report(C1, "FAIL");
  return { w, path, tip, head: () => gitIn(path, "rev-parse", "HEAD") };
}

describe("the send-back after a FAIL verdict", () => {
  test("resumes once in the kept worktree, which is on the default branch tip", async () => {
    const k = await kept();
    await k.w.run();
    expect(k.w.resumed).toHaveLength(1);
    expect(await k.head()).toBe(k.tip);
    expect(k.w.resumed[0]?.message).not.toContain("not rebased");
    expect(k.w.store.cardEventsOfKind("A-1", "verify.sent-back")).toHaveLength(1);
    expect(k.w.store.eventsOfKind("resume.worktree-missing")).toHaveLength(0);
  });

  test("a dirty worktree is not rebased, and the message says so", async () => {
    const k = await kept();
    const before = await k.head();
    writeFileSync(join(k.path, "wip.txt"), "x\n");
    await k.w.run();
    expect(k.w.resumed).toHaveLength(1);
    expect(await k.head()).toBe(before);
    expect(k.w.resumed[0]?.message).toContain("not rebased");
  });
});
