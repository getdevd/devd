/** A gone Engineer whose worktree `devd done` removed is resumed in a new worktree at the tip after a FAIL. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HQ_MACHINE } from "../../../src/core/config.ts";
import { resumeAfterVerification } from "../../../src/tick/rules.ts";
import { verifyLanded } from "../../../src/tick/verify-landed.ts";
import { boundedGitIn, boundedGitRunner } from "../../helpers/bounded-git.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const gitIn = boundedGitIn;

describe("the send-back after a FAIL verdict and a removed worktree", () => {
  test("makes the worktree again at the tip, resumes once and records the send-back", async () => {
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
    await gitIn(repo, "fetch", "-q", "origin");
    // The Engineer ran `devd done`: its worktree and branch are gone.
    const id = w.engineer();
    w.land(C1);
    w.store.appendEvent("card.done", { card: "A-1" });
    w.store.recordSessionExit(id, null);
    w.report(C1, "FAIL");
    expect(existsSync(path)).toBe(false);

    await verifyLanded(w.ctx, "p", (at, s, message) =>
      resumeAfterVerification(w.ctx, at, s, message),
    );

    expect(w.store.cardEventsOfKind("A-1", "verify.sent-back")).toHaveLength(1);
    // One resume, and the session runs again.
    expect(w.runner.resumes).toEqual([id]);
    expect(w.store.getSession(id)?.status).toBe("running");
    expect(existsSync(path)).toBe(true);
    expect(await gitIn(path, "rev-parse", "HEAD")).toBe(tip);
    expect(w.store.eventsOfKind("session.resume-refused")).toHaveLength(0);
  });
});
