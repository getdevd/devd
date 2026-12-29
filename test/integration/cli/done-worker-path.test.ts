/**
 * The installed program, on a disposable home: `devd done` of a held card whose `ship.pushed`
 * holds a worker path puts the clean worktree at the landed commit; an event that names
 * the key of another repository keeps the worktree as it is.
 */
import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { HQ_MACHINE } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { boundedGitIn } from "../../helpers/bounded-git.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

let binary = "";
const COMPILE_MS = 120_000;
const CHILD_MS = 3_000;
beforeAll(async () => {
  binary = await buildHostBinary();
}, COMPILE_MS + 2_000);

/** A held card at `card` with real git; its push event holds `push` fields over the worker path. */
async function plant(home: string, card: string, push: Record<string, unknown>) {
  const root = join(home, card);
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const other = join(root, "other");
  mkdirSync(root, { recursive: true });
  await boundedGitIn(root, "init", "-q", "--bare", "-b", "main", origin);
  await boundedGitIn(root, "clone", "-q", origin, repo);
  writeFileSync(join(repo, "a.txt"), "a\n");
  await boundedGitIn(repo, "add", ".");
  await boundedGitIn(repo, "commit", "-q", "-m", "init");
  await boundedGitIn(repo, "push", "-q", "origin", "HEAD:main");
  const path = join(repo, ".devd", "worktrees", card);
  mkdirSync(join(repo, ".devd", "worktrees"), { recursive: true });
  await boundedGitIn(repo, "worktree", "add", "-q", "-b", `devd/${card}`, path, "main");
  writeFileSync(join(path, "c.txt"), "c\n");
  await boundedGitIn(path, "add", ".");
  await boundedGitIn(path, "commit", "-q", "-m", "work");
  const pushed = await boundedGitIn(path, "rev-parse", "HEAD");
  await boundedGitIn(root, "clone", "-q", origin, other);
  writeFileSync(join(other, "c.txt"), "c\n");
  await boundedGitIn(other, "add", ".");
  await boundedGitIn(other, "commit", "-q", "-m", "squash");
  await boundedGitIn(other, "push", "-q", "origin", "HEAD:main");
  const landed = await boundedGitIn(other, "rev-parse", "HEAD");
  return { path, pushed, landed, push };
}

test(
  "the installed devd done follows the key, not the worker path",
  async () => {
    const home = lastingTempDir("devd-done-worker-", () => {});
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ connections: {}, projects: {}, claude_model: "claude-sonnet-5-5" }),
    );
    const store = (() => {
      const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(5_000));
      if (!opened.ok) throw new Error(opened.error.kind);
      return opened.value;
    })();
    const cases = [
      { card: "C-1", push: { repo_key: "web" } },
      { card: "C-2", push: { repo_key: "api" } },
    ];
    const planted = [];
    for (const [i, c] of cases.entries()) {
      const w = await plant(home, c.card, c.push);
      const id = `00000000-0000-4000-8000-00000000000${i + 1}`;
      insertOpen(store, {
        session_id: id,
        name: `eng:${c.card}`,
        role: "engineer",
        card_id: c.card,
        project: "p1",
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: w.path,
        status: "gone",
        started_at: 1_000,
      });
      store.recordWorktree({
        card_id: c.card,
        machine: HQ_MACHINE,
        path: w.path,
        branch: `devd/${c.card}`,
        created_at: 1,
      });
      store.saveCardText({
        card_id: LinearId.parse(c.card),
        connection: "c",
        title: "t",
        description:
          "## Goal\n\nx\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: It works.\n",
        saved_at: 1,
      });
      store.upsertCard({
        card_id: CardId.parse(c.card),
        repo: "/hq/web",
        card_class: null,
        spawn_time: 1_000,
        merge_time: 2_000,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      });
      store.setCardRepos(c.card, [{ repo_key: "web", clone_root: join(home, c.card, "repo") }]);
      store.appendEvent("ship.pushed", {
        card: c.card,
        commit: w.pushed,
        branch: `devd/${c.card}`,
        repo: "/worker/queue-repos/web",
        ...c.push,
      });
      store.recordLandingEvent(CardId.parse(c.card), "c", w.landed, { repo: "/hq/web" });
      planted.push(w);
    }
    store.close();

    const version = await exec({
      cmd: binary,
      args: ["--version"],
      purpose: "test: installed devd version",
      timeoutMs: CHILD_MS,
      env: childEnv(home),
    });
    console.log(`devd version: ${version.stdout.trim()}`);
    for (const c of cases) {
      const res = await exec({
        cmd: binary,
        args: ["done", "--card", c.card],
        purpose: "test: devd done of a held card",
        timeoutMs: CHILD_MS,
        env: childEnv(home),
      });
      expect(res.exitCode).toBe(0);
    }
    const [kept, other] = planted;
    if (kept === undefined || other === undefined) throw new Error("planted");
    expect(await boundedGitIn(kept.path, "rev-parse", "HEAD")).toBe(kept.landed);
    expect(await boundedGitIn(other.path, "rev-parse", "HEAD")).toBe(other.pushed);
  },
  COMPILE_MS,
);
