import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { sessionEnv } from "../../../src/sessions/runner.ts";
import { exec } from "../../helpers/cli.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { childEnv } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { writeRepoConfig } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CONNECTION = {
  kind: "linear",
  workspace: "personal",
  team: "A",
  api_key_env: "DEVD_TEST_KEY_ONE",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

/** A project with the named repos `a` (the rig's repo) and `b`; `b` has a repo config when `ready`. */
async function two(ready = true) {
  const t = await engineerRepo();
  const b = await GitRepo.create({ "b.txt": "b\n" }, tempDir());
  if (ready) writeRepoConfig(b.dir);
  writeFileSync(
    join(t.repo.home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: { one: CONNECTION },
      projects: {
        p1: {
          repo: t.repo.dir,
          connection: "one",
          repos: { a: { path: t.repo.dir }, b: { path: b.dir } },
        },
      },
    }),
  );
  const wt = (dir: string, card = "A-1") => join(dir, ".devd", "worktrees", card);
  const rows = (card = "A-1") =>
    t.db((s) => s.worktreesOf(card, "hq").map((r) => [r.repo_key, r.path]));
  const members = (card = "A-1") => t.db((s) => s.cardRepos(card));
  /** The card text as the tracker has it and as HQ saved it at its last read. */
  const lines = (text: string, saved = true) => {
    t.tracker.put("A-1", "Todo", "Greet the user", text);
    if (!saved) return t.approveSpec("A-1");
    t.db((s) =>
      s.saveCardText({
        card_id: LinearId.parse("A-1"),
        connection: "one",
        title: "Greet the user",
        description: text,
        saved_at: 1,
      }),
    );
    t.approveSpec("A-1");
  };
  return { t, a: t.repo.dir, b: b.dir, wt, rows, members, lines };
}

/** Runs git in `dir` and returns its exit code. */
async function git(dir: string, args: string[]): Promise<number> {
  const res = await exec({
    cmd: "git",
    args: ["-C", dir, ...args],
    env: childEnv(dir, {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    }),
    cwd: dir,
    purpose: "test: git in the second clone",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 20_000,
  });
  return res.exitCode ?? -1;
}

/** Whether the card's branch exists in the clone at `dir`. */
const branchIn = async (dir: string) =>
  (await git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/devd/A-1"])) === 0;

const BOTH = ["spawn", "engineer", "--card", "A-1", "--repo", "a", "--repo", "b"];
const TEXT =
  "It greets.\nRepo: a\nRepo: b\nRepo: a\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.";

describe("a card of several repositories", () => {
  test("two --repo flags make one worktree per clone and one session in the first", async () => {
    const w = await two();
    const res = await w.t.cli(BOTH);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(existsSync(w.wt(w.a))).toBe(true);
    expect(existsSync(w.wt(w.b))).toBe(true);
    expect(await w.t.hasBranch("devd/A-1")).toBe(true);
    expect(w.members()).toEqual(["a", "b"]);
    expect(w.rows()).toEqual([
      ["a", w.wt(w.a)],
      ["b", w.wt(w.b)],
    ]);
    const spec = w.t.runner.specs[0];
    if (spec === undefined) throw new Error("no session started");
    expect(w.t.runner.specs).toHaveLength(1);
    expect(spec.cwd).toBe(w.wt(w.a));
    const env = sessionEnv(spec, ID1);
    expect(env.DEVD_WORKTREE).toBe(w.wt(w.a));
    expect(JSON.parse(env.DEVD_WORKTREES ?? "")).toEqual([w.wt(w.a), w.wt(w.b)]);
  }, 60_000);

  test("two Repo lines give the same result with no flag; a repeated line counts once", async () => {
    const w = await two();
    w.lines(TEXT);
    const res = await w.t.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(w.members()).toEqual(["a", "b"]);
    expect(w.rows()).toEqual([
      ["a", w.wt(w.a)],
      ["b", w.wt(w.b)],
    ]);
    expect(w.t.runner.specs[0]?.worktrees).toEqual([w.wt(w.a), w.wt(w.b)]);
  }, 60_000);

  test("Repo lines of a card HQ has not saved are read from the tracker", async () => {
    const w = await two();
    w.lines(TEXT, false);
    const res = await w.t.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(w.members()).toEqual(["a", "b"]);
    expect(existsSync(w.wt(w.b))).toBe(true);
  }, 60_000);

  test("a failure at the second repo keeps a worktree that was there before, and leaves no row", async () => {
    const w = await two(false);
    await w.t.repo.git(["worktree", "add", w.wt(w.a), "devd/A-1"]);
    const sentinel = join(w.wt(w.a), "uncommitted.txt");
    writeFileSync(sentinel, "work in progress\n");
    const res = await w.t.cli(BOTH);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("b: ");
    expect(readFileSync(sentinel, "utf8")).toBe("work in progress\n");
    expect(await w.t.hasBranch("devd/A-1")).toBe(true);
    expect(existsSync(w.wt(w.b))).toBe(false);
    expect(w.rows()).toEqual([]);
    expect(w.members()).toEqual([]);
    expect(w.t.runner.specs).toEqual([]);
  }, 60_000);

  test("two keys that name one clone are refused before anything is written", async () => {
    const w = await two();
    const link = join(tempDir(), "link");
    symlinkSync(w.a, link);
    const path = join(w.t.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.projects.p1.repos.c = { path: link };
    writeFileSync(path, JSON.stringify(config));
    const res = await w.t.cli(["spawn", "engineer", "--card", "A-1", "--repo", "a", "--repo", "c"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("repositories a and c are one clone");
    expect(w.members()).toEqual([]);
    expect(w.rows()).toEqual([]);
    expect(w.t.runner.specs).toEqual([]);
  }, 60_000);

  test("an unknown key is refused before any worktree is made", async () => {
    const w = await two();
    const res = await w.t.cli([...BOTH.slice(0, 6), "--repo", "z"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("z");
    expect(existsSync(w.wt(w.a))).toBe(false);
    expect(w.members()).toEqual([]);
    expect(w.rows()).toEqual([]);
    expect(w.t.runner.specs).toEqual([]);
  }, 60_000);

  test("flags that differ from the stored membership are refused", async () => {
    const w = await two();
    expect((await w.t.cli(BOTH)).code).toBe(0);
    const res = await w.t.cli(["spawn", "engineer", "--card", "A-1", "--repo", "b"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("the card's repositories are a, b; --repo b differs");
    expect(w.members()).toEqual(["a", "b"]);
  }, 60_000);

  test("a failure at the second repo removes this attempt's worktrees and starts no session", async () => {
    const w = await two(false);
    // A-2 has no branch yet, so the attempt makes the branch and must remove it.
    const res = await w.t.cli(["spawn", "engineer", "--card", "A-2", "--repo", "a", "--repo", "b"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("b: ");
    expect(existsSync(w.wt(w.a, "A-2"))).toBe(false);
    expect(existsSync(w.wt(w.b, "A-2"))).toBe(false);
    expect(await w.t.hasBranch("devd/A-2")).toBe(false);
    expect(w.members("A-2")).toEqual([]);
    expect(w.rows("A-2")).toEqual([]);
    expect(w.t.runner.specs).toEqual([]);
  }, 60_000);

  test("a failed spawn puts back the row the repo had at another path", async () => {
    const w = await two(false);
    w.t.db((s) => s.recordWorktree(OLD_ROW));
    const res = await w.t.cli(["spawn", "engineer", "--card", "A-2", "--repo", "a", "--repo", "b"]);
    expect(res.code).not.toBe(0);
    expect(existsSync(w.wt(w.a, "A-2"))).toBe(false);
    expect(w.t.db((s) => s.worktreesOf("A-2", "hq"))).toEqual([OLD_ROW]);
    expect(replacedFrom(w)).toEqual([OLD_ROW.path, w.wt(w.a, "A-2")]);
  }, 60_000);

  test("an undo that removes the directory but not the branch puts back the row the repo had", async () => {
    const w = await two(false);
    w.t.db((s) => s.recordWorktree(OLD_ROW));
    // git branch -D needs this lock; git worktree add -b and git worktree remove do not.
    writeFileSync(join(w.a, ".git", "packed-refs.lock"), "");
    const res = await w.t.cli(["spawn", "engineer", "--card", "A-2", "--repo", "a", "--repo", "b"]);
    rmSync(join(w.a, ".git", "packed-refs.lock"));
    expect(res.code).not.toBe(0);
    expect(existsSync(w.wt(w.a, "A-2"))).toBe(false);
    expect(await w.t.hasBranch("devd/A-2")).toBe(true);
    expect(w.t.db((s) => s.worktreesOf("A-2", "hq"))).toEqual([OLD_ROW]);
  }, 60_000);

  for (const before of [false, true])
    test(`a worktree the undo cannot remove keeps a row (${before ? "replacing" : "no"} earlier row)`, async () => {
      const w = await two();
      writeRepoConfig(w.a, { setup: ["sh", "-c", 'git worktree lock "$PWD"; exit 1'] });
      if (before) w.t.db((s) => s.recordWorktree(OLD_ROW));
      const res = await w.t.cli([
        ...["spawn", "engineer", "--card", "A-2", "--repo", "a", "--repo", "b"],
      ]);
      expect(res.code).not.toBe(0);
      expect(existsSync(w.wt(w.a, "A-2"))).toBe(true);
      expect(w.rows("A-2")).toEqual([["a", w.wt(w.a, "A-2")]]);
      expect(replacedFrom(w)).toEqual(before ? [OLD_ROW.path] : []);
    }, 60_000);

  test("several repositories with --worktree are refused", async () => {
    const w = await two();
    const res = await w.t.cli([...BOTH, "--worktree", w.wt(w.a)]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("cannot continue an existing worktree");
    expect(w.t.runner.specs).toEqual([]);
  }, 60_000);

  test("a one-repo spawn stores no membership and no DEVD_WORKTREES", async () => {
    const w = await two();
    const res = await w.t.cli(["spawn", "engineer", "--card", "A-1", "--repo", "a"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(w.members()).toEqual([]);
    expect(w.rows()).toEqual([[undefined, w.wt(w.a)]]);
    const spec = w.t.runner.specs[0];
    if (spec === undefined) throw new Error("no session started");
    expect(spec.worktrees).toBeUndefined();
    expect(sessionEnv(spec, ID1).DEVD_WORKTREES).toBeUndefined();
  }, 60_000);
});

describe("a relaunch keeps the repos devd knows for the card", () => {
  for (const project of [[], ["--project", "p1"]]) {
    test(`--repo that leaves out the earlier Engineer's repo is refused (${project.join(" ") || "no --project"})`, async () => {
      const w = await two();
      // devd spawn runs in the repo it starts the Engineer in.
      const spawn = (cwd: string, ...args: string[]) =>
        w.t.cli(["spawn", "engineer", "--card", "A-1", ...project, ...args], cwd);
      expect((await spawn(w.b, "--repo", "b")).code).toBe(0);
      expect((await w.t.cli(["stop", "eng:A-1"])).code).toBe(0);
      const started = w.t.runner.specs.length;
      const wrong = await spawn(w.a, "--repo", "a");
      expect(wrong.code).not.toBe(0);
      expect(wrong.err).toContain("leaves out b");
      expect(w.t.runner.specs).toHaveLength(started);
      expect(existsSync(w.wt(w.a))).toBe(false);
      const plain = await spawn(w.b);
      expect(plain.err).toBe("");
      expect(plain.code).toBe(0);
      expect(w.t.runner.specs.at(-1)?.cwd).toBe(w.wt(w.b));
    }, 60_000);
  }

  test("--override --reason moves the card to another repo", async () => {
    const w = await two();
    expect((await w.t.cli(["spawn", "engineer", "--card", "A-1", "--repo", "b"], w.b)).code).toBe(
      0,
    );
    expect((await w.t.cli(["stop", "eng:A-1"])).code).toBe(0);
    const moved = await w.t.cli([
      ...["spawn", "engineer", "--card", "A-1", "--repo", "a"],
      ...["--override", "--reason", "moved"],
    ]);
    expect(moved.err).toBe("");
    expect(moved.code).toBe(0);
    expect(w.t.runner.specs.at(-1)?.cwd).toBe(w.wt(w.a));
  }, 60_000);

  /** Spawns A-1 in b, stops it, and spawns it again in a: the card moved to another clone. */
  async function movedToA() {
    const w = await two();
    expect((await w.t.cli(["spawn", "engineer", "--card", "A-1", "--repo", "b"], w.b)).code).toBe(
      0,
    );
    expect((await w.t.cli(["stop", "eng:A-1"])).code).toBe(0);
    const moved = await w.t.cli([
      ...["spawn", "engineer", "--card", "A-1", "--repo", "a"],
      ...["--override", "--reason", "moved"],
    ]);
    expect(moved.code).toBe(0);
    expect(w.rows()).toEqual([[undefined, w.wt(w.a)]]);
    expect(replacedFrom(w)).toEqual([w.wt(w.b)]);
    return w;
  }

  test("after a move to another clone, devd done removes the new worktree and keeps the old one", async () => {
    const w = await movedToA();
    landed(w);
    const res = await w.t.cli(["done", "--card", "A-1"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(existsSync(w.wt(w.a))).toBe(false);
    expect(await w.t.hasBranch("devd/A-1")).toBe(false);
    expect(existsSync(w.wt(w.b))).toBe(true);
    expect(w.rows()).toEqual([]);
  }, 60_000);

  test("after a move to another clone, devd worktree remove removes the new worktree only", async () => {
    const w = await movedToA();
    expect((await w.t.cli(["stop", "eng:A-1"])).code).toBe(0);
    const res = await w.t.cli(["worktree", "remove", "A-1", "--yes"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(existsSync(w.wt(w.a))).toBe(false);
    expect(await w.t.hasBranch("devd/A-1")).toBe(false);
    expect(existsSync(w.wt(w.b))).toBe(true);
    expect(w.rows()).toEqual([]);
  }, 60_000);

  test("a Repo line only the tracker has refuses --repo that leaves it out", async () => {
    const w = await two();
    w.lines(
      "It greets.\nRepo: b\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
      false,
    );
    const wrong = await w.t.cli(["spawn", "engineer", "--card", "A-1", "--repo", "a"]);
    expect(wrong.code).not.toBe(0);
    expect(wrong.err).toContain("leaves out b");
    expect(w.t.runner.specs).toEqual([]);
    const right = await w.t.cli(["spawn", "engineer", "--card", "A-1", "--repo", "b"], w.b);
    expect(right.err).toBe("");
    expect(right.code).toBe(0);
    expect(w.t.runner.specs.at(-1)?.cwd).toBe(w.wt(w.b));
  }, 60_000);

  test("the tracker's Repo line wins over HQ's older saved copy", async () => {
    const w = await two();
    w.lines(
      "It greets.\nRepo: b\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
    );
    w.lines(
      "It greets.\nRepo: a\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
      false,
    );
    const res = await w.t.cli(["spawn", "engineer", "--card", "A-1", "--repo", "a"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(w.t.runner.specs.at(-1)?.cwd).toBe(w.wt(w.a));
  }, 60_000);
});

/** Records a landing, so `devd done` does not refuse the card. */
/** The key-a row of A-2 that an earlier spawn left in another clone. */
const OLD_ROW = {
  card_id: "A-2",
  machine: "hq",
  path: "/elsewhere/.devd/worktrees/A-2",
  branch: "devd/A-2",
  repo_key: "a",
  created_at: 5,
};

/** The old path of each `worktree.replaced` event, oldest first. */
const replacedFrom = (w: Awaited<ReturnType<typeof two>>) =>
  w.t.db((s) => s.eventsOfKind("worktree.replaced").map((e) => e.data.old_path));

function landed(w: Awaited<ReturnType<typeof two>>) {
  w.t.db((s) =>
    s.recordMerge({ card_id: CardId.parse("A-1"), repo: "a", merge_time: 5, card_class: "1-3" }),
  );
}

describe("cleanup and resume of a card of several repositories", () => {
  test("devd done removes both worktrees and branches; the membership stays", async () => {
    const w = await two();
    expect((await w.t.cli(BOTH)).code).toBe(0);
    landed(w);
    const res = await w.t.cli(["done", "--card", "A-1"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(res.out).toContain(w.wt(w.a));
    expect(res.out).toContain(w.wt(w.b));
    expect(existsSync(w.wt(w.a))).toBe(false);
    expect(existsSync(w.wt(w.b))).toBe(false);
    expect(await w.t.hasBranch("devd/A-1")).toBe(false);
    expect(await branchIn(w.b)).toBe(false);
    expect(w.rows()).toEqual([]);
    expect(w.members()).toEqual(["a", "b"]);
  }, 60_000);

  test("unsaved work in the second worktree refuses the removal of both; --yes removes both", async () => {
    const w = await two();
    expect((await w.t.cli(BOTH)).code).toBe(0);
    expect((await w.t.cli(["stop", "eng:A-1"])).code).toBe(0);
    writeFileSync(join(w.wt(w.b), "notes.txt"), "work in progress\n");
    const refused = await w.t.cli(["worktree", "remove", "A-1"]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("notes.txt");
    expect(existsSync(w.wt(w.a))).toBe(true);
    expect(existsSync(w.wt(w.b))).toBe(true);
    expect(w.rows()).toHaveLength(2);
    const removed = await w.t.cli(["worktree", "remove", "A-1", "--yes"]);
    expect(removed.err).toBe("");
    expect(removed.code).toBe(0);
    expect(existsSync(w.wt(w.a))).toBe(false);
    expect(existsSync(w.wt(w.b))).toBe(false);
    expect(await branchIn(w.b)).toBe(false);
    expect(w.rows()).toEqual([]);
    expect(w.members()).toEqual(["a", "b"]);
  }, 60_000);

  test("a second clone that git cannot read keeps both worktrees; done works once it is back", async () => {
    const w = await two();
    expect((await w.t.cli(BOTH)).code).toBe(0);
    landed(w);
    renameSync(join(w.b, ".git"), join(w.b, ".git-away"));
    expect((await w.t.cli(["done", "--card", "A-1"])).code).not.toBe(0);
    expect(existsSync(w.wt(w.a))).toBe(true);
    expect(w.rows()).toHaveLength(2);
    renameSync(join(w.b, ".git-away"), join(w.b, ".git"));
    const again = await w.t.cli(["done", "--card", "A-1"]);
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    expect(existsSync(w.wt(w.a))).toBe(false);
    expect(existsSync(w.wt(w.b))).toBe(false);
    expect(w.rows()).toEqual([]);
  }, 60_000);

  test("a second removal that fails keeps only its row; done again removes it", async () => {
    const w = await two();
    expect((await w.t.cli(BOTH)).code).toBe(0);
    landed(w);
    // A locked worktree can be read, so the check before the removal passes; git refuses to remove it.
    expect(await git(w.b, ["worktree", "lock", w.wt(w.b)])).toBe(0);
    const res = await w.t.cli(["done", "--card", "A-1"]);
    expect(res.code).not.toBe(0);
    expect(existsSync(w.wt(w.a))).toBe(false);
    expect(existsSync(w.wt(w.b))).toBe(true);
    expect(w.rows()).toEqual([["b", w.wt(w.b)]]);
    expect(await git(w.b, ["worktree", "unlock", w.wt(w.b)])).toBe(0);
    const again = await w.t.cli(["done", "--card", "A-1"]);
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    expect(existsSync(w.wt(w.b))).toBe(false);
    expect(await branchIn(w.b)).toBe(false);
    expect(w.rows()).toEqual([]);
  }, 60_000);

  test("done removes the second worktree when only the first was removed before", async () => {
    const w = await two();
    expect((await w.t.cli(BOTH)).code).toBe(0);
    landed(w);
    // As after a removal that failed at the second worktree: the first and its row are gone.
    expect(await git(w.a, ["worktree", "remove", "--force", w.wt(w.a)])).toBe(0);
    w.t.db((s) => s.deleteWorktree("A-1", "hq", "a"));
    expect(w.rows()).toEqual([["b", w.wt(w.b)]]);
    const res = await w.t.cli(["done", "--card", "A-1"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(existsSync(w.wt(w.b))).toBe(false);
    expect(await branchIn(w.b)).toBe(false);
    expect(w.rows()).toEqual([]);
  }, 60_000);

  const unsaved: [string, boolean][] = [
    ["a file that is not committed", false],
    ["a commit that is not on the default branch", true],
  ];
  for (const [name, commit] of unsaved) {
    test(`done keeps every worktree when the second has ${name}`, async () => {
      const w = await two();
      expect((await w.t.cli(BOTH)).code).toBe(0);
      writeFileSync(join(w.wt(w.b), "notes.txt"), "work in progress\n");
      if (commit) {
        await git(w.wt(w.b), ["add", "notes.txt"]);
        expect(await git(w.wt(w.b), ["commit", "-q", "-m", "Keep notes"])).toBe(0);
      }
      landed(w);
      const res = await w.t.cli(["done", "--card", "A-1"]);
      expect(res.code).not.toBe(0);
      expect(res.err).toContain(commit ? "Keep notes" : "notes.txt");
      expect(existsSync(w.wt(w.a))).toBe(true);
      expect(existsSync(w.wt(w.b))).toBe(true);
      expect(await branchIn(w.b)).toBe(true);
      expect(w.rows()).toHaveLength(2);
      expect(w.t.runner.stops).toHaveLength(0);
    }, 60_000);
  }

  test("a resume makes a missing second worktree again from its branch and gives both edit roots", async () => {
    const w = await two();
    expect((await w.t.cli(BOTH)).code).toBe(0);
    writeFileSync(join(w.wt(w.b), "kept.txt"), "kept\n");
    await git(w.wt(w.b), ["add", "kept.txt"]);
    await git(w.wt(w.b), ["commit", "-q", "-m", "Keep a file"]);
    expect((await w.t.cli(["stop", "eng:A-1"])).code).toBe(0);
    rmSync(w.wt(w.b), { recursive: true, force: true });
    const res = await w.t.cli(["resume", "eng:A-1"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(readFileSync(join(w.wt(w.b), "kept.txt"), "utf8")).toBe("kept\n");
    const spec = w.t.runner.resumes.at(-1)?.spec;
    if (spec === undefined) throw new Error("no session resumed");
    expect(spec.cwd).toBe(w.wt(w.a));
    expect(JSON.parse(sessionEnv(spec, ID1).DEVD_WORKTREES ?? "")).toEqual([w.wt(w.a), w.wt(w.b)]);
  }, 60_000);

  test("a respawn after both worktrees were removed makes both again from the stored membership", async () => {
    const w = await two();
    expect((await w.t.cli(BOTH)).code).toBe(0);
    expect((await w.t.cli(["stop", "eng:A-1"])).code).toBe(0);
    expect((await w.t.cli(["worktree", "remove", "A-1", "--yes"])).code).toBe(0);
    expect(w.rows()).toEqual([]);
    const res = await w.t.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(w.rows()).toEqual([
      ["a", w.wt(w.a)],
      ["b", w.wt(w.b)],
    ]);
    expect(w.t.runner.specs.at(-1)?.worktrees).toEqual([w.wt(w.a), w.wt(w.b)]);
  }, 60_000);
});
