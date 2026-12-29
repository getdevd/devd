import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { HQ_MACHINE } from "../../src/core/config.ts";
import { CardId, LinearId } from "../../src/core/ids.ts";
import { Store } from "../../src/core/store.ts";
import type { DoneDeps } from "../../src/sessions/done.ts";
import { hashSessionSecret } from "../../src/sessions/secret.ts";
import { boundedGitIn, boundedGitRunner } from "./bounded-git.ts";
import { insertOpen } from "./open-card.ts";
import { StubRunner } from "./stub-runner.ts";
import { tempDir } from "./tmp.ts";

export const CARD = LinearId.parse("C-1");
const gitIn = boundedGitIn;
const ID = "00000000-0000-4000-8000-000000000001";
const NO_USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

/**
 * A landed card on real git: a bare origin, a primary clone, the worktree `devd/C-1` with one
 * commit that `ship.pushed` names, and a landing that is a squash on origin's main (another
 * commit id, not yet fetched into the clone). The session of the card has ended.
 */
export async function heldWorld() {
  const dir = tempDir("devd-held-");
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const origin = join(dir, "origin.git");
  const repo = join(dir, "repo");
  const other = join(dir, "other");
  await gitIn(dir, "init", "-q", "--bare", "-b", "main", origin);
  await gitIn(dir, "clone", "-q", origin, repo);
  writeFileSync(join(repo, "a.txt"), "a\n");
  await gitIn(repo, "add", ".");
  await gitIn(repo, "commit", "-q", "-m", "init");
  await gitIn(repo, "push", "-q", "origin", "HEAD:main");
  const path = join(repo, ".devd", "worktrees", "C-1");
  mkdirSync(join(repo, ".devd", "worktrees"), { recursive: true });
  await gitIn(repo, "worktree", "add", "-q", "-b", "devd/C-1", path, "main");
  writeFileSync(join(path, "c.txt"), "c\n");
  await gitIn(path, "add", ".");
  await gitIn(path, "commit", "-q", "-m", "work");
  const pushed = await gitIn(path, "rev-parse", "HEAD");
  // The landing is a squash made elsewhere: another commit id that the clone has not fetched.
  await gitIn(dir, "clone", "-q", origin, other);
  writeFileSync(join(other, "c.txt"), "c\n");
  await gitIn(other, "add", ".");
  await gitIn(other, "commit", "-q", "-m", "squash of C-1");
  await gitIn(other, "push", "-q", "origin", "HEAD:main");
  const landed = await gitIn(other, "rev-parse", "HEAD");
  const runner = new StubRunner();
  insertOpen(store, {
    session_id: ID,
    name: "eng:C-1",
    role: "engineer",
    card_id: "C-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: path,
    status: "running",
    started_at: 1_000,
  });
  store.setSessionSecretHash(ID, hashSessionSecret("s"));
  runner.status_.set(ID, "running");
  store.recordWorktree({
    card_id: "C-1",
    machine: HQ_MACHINE,
    path,
    branch: "devd/C-1",
    created_at: 1,
  });
  store.saveCardText({
    card_id: CARD,
    connection: "c",
    title: "t",
    description: "## Goal\n\nx\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: It works.\n",
    saved_at: 1,
  });
  store.upsertCard({
    card_id: CardId.parse("C-1"),
    repo: "/r/r",
    card_class: null,
    spawn_time: 1_000,
    merge_time: 2_000,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  store.appendEvent("ship.pushed", {
    card: "C-1",
    commit: pushed,
    branch: "devd/C-1",
    repo: "/r/r",
  });
  store.recordLandingEvent(CardId.parse("C-1"), "c", landed, { repo: "/r/r" });
  const deps: DoneDeps = {
    store,
    runner,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    git: boundedGitRunner,
  };
  const verdict = (v: "PASS" | "FAIL", commit = landed) =>
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("C-1"),
        commit_sha: commit,
        verdict: v,
        criteria: JSON.stringify([{ n: 1, verdict: v, evidence: "e" }]),
      },
      NO_USAGE,
    );
  return {
    dir,
    clock,
    store,
    runner,
    deps,
    repo,
    origin,
    path,
    pushed,
    landed,
    verdict,
    session: ID,
    head: () => gitIn(path, "rev-parse", "HEAD"),
    git: (...args: string[]) => gitIn(repo, ...args),
  };
}
