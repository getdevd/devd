import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import {
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  type NewReviewVerdict,
  Store,
} from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const BASE = "b".repeat(40);
const BASE2 = "c".repeat(40);
const TREE = "d".repeat(40);

function openOrThrow(path: string): Store {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

const fresh = () => openOrThrow(join(tempDir(), "devd.db"));

const worktree = (repo_key?: string) => ({
  card_id: "A-1",
  machine: "hq",
  path: `/r/${repo_key ?? "one"}/.devd/worktrees/A-1`,
  branch: "devd/A-1",
  created_at: 7_000,
  ...(repo_key === undefined ? {} : { repo_key }),
});

const verification = (base: string, verified_at: number, passed = true) => ({
  card_id: CARD,
  base_commit: base,
  tree_id: TREE,
  passed,
  verified_at,
  result: { at: verified_at },
});

/** A store file at version 83 with one worktree row and one verification row. */
function storeAt83(): string {
  const path = join(tempDir(), "devd.db");
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA synchronous = OFF");
  db.run("BEGIN");
  for (const m of MIGRATIONS.filter((m) => m.version <= 83)) db.run(m.sql);
  db.run("COMMIT");
  db.run("PRAGMA user_version = 83");
  db.run(
    `INSERT INTO worktrees (card_id, machine, path, branch, created_at, clone_root, retained)
     VALUES ('A-1', 'hq', '/r/one/.devd/worktrees/A-1', 'devd/A-1', 7000, '/r/one', 1)`,
  );
  db.run(
    `INSERT INTO verifications (card_id, base_commit, tree_id, stage, legacy, passed,
      verified_at, result)
     VALUES ('A-1', '${BASE}', '${TREE}', 'full', 0, 1, 100, '{"at":100}')`,
  );
  db.close();
  return path;
}

describe("a store from version 83", () => {
  test("opens at the new version and keeps its worktree row with repo_key ''", () => {
    const path = storeAt83();
    const store = openOrThrow(path);
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(84);
    expect(store.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    const row = { ...worktree(), clone_root: "/r/one", retained: true };
    expect(store.listWorktrees()).toEqual([row]);
    expect(store.getWorktree("A-1", "hq")).toEqual(row);
    store.close();
    const raw = new Database(path, { readonly: true });
    expect(raw.query("SELECT card_id, machine, repo_key FROM worktrees").all()).toEqual([
      { card_id: "A-1", machine: "hq", repo_key: "" },
    ]);
    raw.close();
  });

  test("keeps its verification row, and returns it for the repo key ''", () => {
    const store = openOrThrow(storeAt83());
    expect(store.getVerification(CARD, BASE, TREE, "full")).toEqual(verification(BASE, 100));
    expect(store.getVerification(CARD, BASE, TREE, "full", "a")).toBeNull();
    store.close();
  });
});

describe("worktree rows per repo", () => {
  test("two rows with different repo keys both store, and worktreesOf follows the membership order", () => {
    const store = fresh();
    store.recordWorktree(worktree("a"));
    store.recordWorktree(worktree("b"));
    // A second record of the same repo keeps the first row.
    store.recordWorktree({ ...worktree("b"), created_at: 9_000 });
    expect(store.listWorktrees()).toHaveLength(2);
    const set = store.setCardRepos("A-1", [
      { repo_key: "b", clone_root: "/r/b" },
      { repo_key: "a", clone_root: "/r/a" },
    ]);
    expect(set.ok).toBe(true);
    expect(store.worktreesOf("A-1", "hq")).toEqual([worktree("b"), worktree("a")]);
    expect(store.getWorktree("A-1", "hq")).toEqual(worktree("b"));
    expect(store.worktreesOf("A-1", "other")).toEqual([]);
    store.close();
  });

  test("a record at another path replaces only the row of its repo on its machine", () => {
    const store = fresh();
    store.recordWorktree(worktree("a"));
    store.recordWorktree({ ...worktree("b"), retained: true, clone_root: "/r/b" });
    const elsewhere = { ...worktree("b"), machine: "w1" };
    store.recordWorktree(elsewhere);
    const moved = { ...worktree("b"), path: "/s/b/.devd/worktrees/A-1", created_at: 9_000 };
    store.recordWorktree(moved);
    expect(store.worktreesOf("A-1", "hq")).toEqual([worktree("a"), moved]);
    expect(store.worktreesOf("A-1", "w1")).toEqual([elsewhere]);
    expect(store.eventsOfKind("worktree.replaced").map((e) => e.data)).toEqual([
      {
        card: "A-1",
        machine: "hq",
        repo_key: "b",
        old_path: "/r/b/.devd/worktrees/A-1",
        path: "/s/b/.devd/worktrees/A-1",
      },
    ]);
    store.close();
  });

  test("the '' row is the primary and comes first", () => {
    const store = fresh();
    store.setCardRepos("A-1", [{ repo_key: "a", clone_root: "/r/a" }]);
    store.recordWorktree(worktree("a"));
    store.recordWorktree(worktree("z"));
    store.recordWorktree(worktree());
    expect(store.worktreesOf("A-1", "hq")).toEqual([worktree(), worktree("a"), worktree("z")]);
    expect(store.getWorktree("A-1", "hq")).toEqual(worktree());
    store.close();
  });

  test("deleteWorktree with a key removes only that row; with no key it removes every row", () => {
    const store = fresh();
    store.recordWorktree(worktree("a"));
    store.recordWorktree(worktree("b"));
    store.recordWorktree({ ...worktree("a"), machine: "w1" });
    store.deleteWorktree("A-1", "hq", "a");
    expect(store.worktreesOf("A-1", "hq")).toEqual([worktree("b")]);
    expect(store.worktreesOf("A-1", "w1")).toEqual([{ ...worktree("a"), machine: "w1" }]);
    store.recordWorktree(worktree("a"));
    store.deleteWorktree("A-1", "hq");
    expect(store.worktreesOf("A-1", "hq")).toEqual([]);
    expect(store.worktreesOf("A-1", "w1")).toHaveLength(1);
    store.close();
  });
});

describe("card membership", () => {
  const two = [
    { repo_key: "a", clone_root: "/r/a" },
    { repo_key: "b", clone_root: "/r/b" },
  ];

  test("a card with no membership has no repos", () => {
    const store = fresh();
    expect(store.cardRepos("A-1")).toEqual([]);
    store.close();
  });

  test("setCardRepos refuses a duplicate key, a duplicate position and two keys of one clone", () => {
    const store = fresh();
    expect(store.setCardRepos("A-1", two)).toEqual({ ok: true, value: undefined });
    expect(
      store.setCardRepos("A-1", [
        { repo_key: "x", clone_root: "/r/x" },
        { repo_key: "x", clone_root: "/r/y" },
      ]),
    ).toEqual({ ok: false, error: { kind: "duplicate-key", repo_key: "x" } });
    expect(
      store.setCardRepos("A-1", [
        { repo_key: "x", clone_root: "/r/x", position: 1 },
        { repo_key: "y", clone_root: "/r/y", position: 1 },
      ]),
    ).toEqual({ ok: false, error: { kind: "duplicate-position", position: 1 } });
    expect(
      store.setCardRepos("A-1", [
        { repo_key: "x", clone_root: "/r/same" },
        { repo_key: "y", clone_root: "/r/same" },
      ]),
    ).toEqual({
      ok: false,
      error: { kind: "same-clone", clone_root: "/r/same", repo_keys: ["x", "y"] },
    });
    // A refusal writes nothing.
    expect(store.cardRepos("A-1")).toEqual(["a", "b"]);
    store.close();
  });

  test("the table itself refuses a duplicate key and a duplicate position", () => {
    const path = join(tempDir(), "devd.db");
    const store = openOrThrow(path);
    store.setCardRepos("A-1", two);
    store.close();
    const raw = new Database(path);
    expect(() => raw.run("INSERT INTO card_repos VALUES ('A-1', 5, 'a')")).toThrow();
    expect(() => raw.run("INSERT INTO card_repos VALUES ('A-1', 0, 'c')")).toThrow();
    raw.close();
  });

  test("cardRepos follows the positions", () => {
    const store = fresh();
    store.setCardRepos("A-1", [
      { repo_key: "a", clone_root: "/r/a", position: 2 },
      { repo_key: "b", clone_root: "/r/b", position: 1 },
    ]);
    expect(store.cardRepos("A-1")).toEqual(["b", "a"]);
    store.close();
  });

  test("deleting every worktree row leaves the membership unchanged", () => {
    const store = fresh();
    store.setCardRepos("A-1", two);
    store.recordWorktree(worktree("a"));
    store.recordWorktree(worktree("b"));
    store.deleteWorktree("A-1", "hq", "a");
    store.deleteWorktree("A-1", "hq");
    expect(store.listWorktrees()).toEqual([]);
    expect(store.cardRepos("A-1")).toEqual(["a", "b"]);
    store.close();
  });
});

describe("verifications per repo", () => {
  test("a PASS of repo a is not returned for repo b or for ''", () => {
    const store = fresh();
    store.putVerification(verification(BASE, 100), "full", "a");
    expect(store.getVerification(CARD, BASE, TREE, "full", "a")).toEqual(verification(BASE, 100));
    expect(store.getVerification(CARD, BASE, TREE, "full", "b")).toBeNull();
    expect(store.getVerification(CARD, BASE, TREE, "full")).toBeNull();
    expect(store.listVerifications()).toEqual([]);
    expect(store.listVerifications("a")).toEqual([verification(BASE, 100)]);
    store.close();
  });

  test("two repos keep their own rows for the same card, base, tree and stage", () => {
    const store = fresh();
    store.putVerification(verification(BASE, 100), "full", "a");
    store.putVerification(verification(BASE, 200, false), "full", "b");
    expect(store.getVerification(CARD, BASE, TREE, "full", "a")?.passed).toBe(true);
    expect(store.getVerification(CARD, BASE, TREE, "full", "b")?.passed).toBe(false);
    store.close();
  });

  test("the clean-rebase carry reads only rows of the same repo key", () => {
    const store = fresh();
    store.putVerification(verification(BASE, 100), "static", "a");
    // A later row of another repo, and a later row of the one-repo key.
    store.putVerification(verification(BASE, 200), "static", "b");
    store.putVerification(verification(BASE, 300), "static");
    expect(store.latestVerificationBefore(CARD, BASE2, "static", "a")).toEqual(
      verification(BASE, 100),
    );
    expect(store.latestVerificationBefore(CARD, BASE2, "static", "b")).toEqual(
      verification(BASE, 200),
    );
    expect(store.latestVerificationBefore(CARD, BASE2, "static")).toEqual(verification(BASE, 300));
    expect(store.latestVerificationBefore(CARD, BASE2, "static", "c")).toBeNull();
    store.close();
  });
});

describe("review findings on the first store card", () => {
  const verdictRow: NewReviewVerdict = {
    card_id: "A-1",
    base_commit: BASE,
    head_tree: TREE,
    verdict: "FAIL",
    findings: "[]",
    round: 1,
  };

  test("two keys whose clone roots are one path in another spelling are refused", () => {
    const store = fresh();
    for (const alias of ["/r/a/.", "/r/a/", "/r/x/../a"]) {
      expect(
        store.setCardRepos("A-1", [
          { repo_key: "a", clone_root: "/r/a" },
          { repo_key: "b", clone_root: alias },
        ]),
      ).toEqual({
        ok: false,
        error: { kind: "same-clone", clone_root: alias, repo_keys: ["a", "b"] },
      });
    }
    expect(store.cardRepos("A-1")).toEqual([]);
    store.close();
  });

  test("after the first review verdict a narrower or other membership is refused and the same membership is accepted", () => {
    const store = fresh();
    const a = { repo_key: "a", clone_root: "/r/a" };
    const b = { repo_key: "b", clone_root: "/r/b" };
    const two = [a, b];
    expect(store.setCardRepos("A-1", two).ok).toBe(true);
    store.recordReviewVerdict(verdictRow);
    for (const changed of [[a], [b, a], [a, { repo_key: "c", clone_root: "/r/c" }], []]) {
      expect(store.setCardRepos("A-1", changed)).toEqual({
        ok: false,
        error: { kind: "after-verdict", card: "A-1" },
      });
      expect(store.cardRepos("A-1")).toEqual(["a", "b"]);
    }
    expect(store.setCardRepos("A-1", two)).toEqual({ ok: true, value: undefined });
    // Another card's verdict does not fix this card.
    expect(store.setCardRepos("A-2", two).ok).toBe(true);
    expect(store.setCardRepos("A-2", [b, a]).ok).toBe(true);
    store.close();
  });

  test("a wider membership after a verdict is accepted and the earlier verdicts no longer count", () => {
    const store = fresh();
    const a = { repo_key: "a", clone_root: "/r/a" };
    const b = { repo_key: "b", clone_root: "/r/b" };
    // A one-repo spawn stores no membership, only the worktree of its clone.
    store.recordWorktree({
      card_id: "A-1",
      machine: "hq",
      path: "/r/a/.devd/worktrees/A-1",
      branch: "devd/A-1",
      clone_root: "/r/a",
      created_at: 1,
    });
    store.recordReviewVerdict({ ...verdictRow, verdict: "PASS" });
    expect(store.reviewPassed("A-1", BASE, TREE)).toBe(true);
    // A membership without the repo it was spawned in is refused.
    expect(store.setCardRepos("A-1", [b, a]).ok).toBe(false);
    expect(store.setCardRepos("A-1", [b]).ok).toBe(false);
    expect(store.cardRepos("A-1")).toEqual([]);
    expect(store.setCardRepos("A-1", [a, b])).toEqual({ ok: true, value: undefined });
    expect(store.cardRepos("A-1")).toEqual(["a", "b"]);
    expect(store.reviewPassed("A-1", BASE, TREE)).toBe(false);
    expect(store.latestReviewVerdictForCard("A-1")).toBeNull();
    // The round stays counted; a new verdict counts again.
    expect(store.reviewBudget("A-1").rounds_used).toBe(1);
    store.recordReviewVerdict({ ...verdictRow, verdict: "PASS", round: 2 });
    expect(store.reviewPassed("A-1", BASE, TREE)).toBe(true);
    store.close();
  });

  test("a retained record of one repo leaves the row of another repo with the same path unchanged", () => {
    const store = fresh();
    const row = { ...worktree(), path: "/shared/A-1" };
    store.recordWorktree({ ...row, repo_key: "a", clone_root: "/r/a" });
    store.recordWorktree({ ...row, repo_key: "b", clone_root: "/r/b" });
    store.recordWorktree({
      ...row,
      repo_key: "a",
      clone_root: "/r/a2",
      branch: "kept",
      retained: true,
    });
    const rows = store.worktreesOf("A-1", "hq");
    expect(rows.find((r) => r.repo_key === "a")).toMatchObject({
      clone_root: "/r/a2",
      branch: "kept",
      retained: true,
    });
    const b = rows.find((r) => r.repo_key === "b");
    expect(b?.clone_root).toBe("/r/b");
    expect(b?.branch).toBe("devd/A-1");
    expect(b?.retained ?? false).toBe(false);
    store.close();
  });

  test("a full PASS of a tree in one repo is no proof for another repo", () => {
    const store = fresh();
    store.putVerification(verification(BASE, 100), "full", "a");
    expect(store.hasFullPassOfTree(TREE, "a")).toBe(true);
    expect(store.hasFullPassOfTree(TREE, "b")).toBe(false);
    expect(store.hasFullPassOfTree(TREE)).toBe(false);
    const other = "e".repeat(40);
    store.appendEvent("verify.attempt", {
      tree: other,
      stage: "full",
      outcome: "passed",
      repo_key: "a",
    });
    expect(store.hasFullPassOfTree(other, "a")).toBe(true);
    expect(store.hasFullPassOfTree(other, "b")).toBe(false);
    expect(store.hasFullPassOfTree(other)).toBe(false);
    const plain = "f".repeat(40);
    store.appendEvent("verify.attempt", { tree: plain, stage: "full", outcome: "passed" });
    expect(store.hasFullPassOfTree(plain)).toBe(true);
    expect(store.hasFullPassOfTree(plain, "a")).toBe(false);
    store.appendEvent("verify.attempt", { tree: "9".repeat(40), outcome: "passed" });
    expect(store.hasFullPassOfTree("9".repeat(40))).toBe(false);
    store.close();
  });
});

/** The session's cwd is in the worktree of `repo`; `key`, when given, is its stored repo_key. */
type Session = readonly [card: string, machine: string, repo: string, at: number, key?: string];

/** A landing record of a card: a commit row in ship_landings, or a merge time in cards. */
type Landed = readonly [card: string, how: "commit" | "merged"];

/** A store file at version 85 with these worktree rows, Engineer sessions and card_repos rows. */
function storeAt85(
  rows: readonly (readonly [card: string, machine: string, key: string, at: number])[],
  sessions: readonly Session[],
  members: readonly (readonly [card: string, key: string])[] = [],
  landed: readonly Landed[] = [],
): string {
  const path = join(tempDir(), "devd.db");
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA synchronous = OFF");
  db.run("BEGIN");
  for (const m of MIGRATIONS.filter((m) => m.version <= 85)) db.run(m.sql);
  db.run("COMMIT");
  db.run("PRAGMA user_version = 85");
  const wt = (card: string, key: string) => `/r/${key}/.devd/worktrees/${card}`;
  for (const [card, machine, key, at] of rows)
    db.query(
      `INSERT INTO worktrees (card_id, machine, path, branch, created_at, repo_key)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(card, machine, wt(card, key), `devd/${card}`, at, key);
  sessions.forEach(([card, machine, repo, at, key], i) => {
    db.query(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
          cwd, status, started_at, repo_key)
         VALUES (?, ?, 'engineer', ?, 'p', ?, 'remote', ?, ?, 'gone', ?, ?)`,
    ).run(
      `s${i}`,
      `eng:${card}:${i}`,
      card,
      machine,
      `s${i}`,
      `${wt(card, repo)}/sub`,
      at,
      key ?? null,
    );
  });
  for (const [card, how] of landed)
    if (how === "commit")
      db.query("INSERT INTO ship_landings (card_id, commit_sha, at) VALUES (?, ?, 1)").run(
        card,
        "a".repeat(40),
      );
    else db.query("INSERT INTO cards (card_id, repo, merge_time) VALUES (?, 'r', 1)").run(card);
  members.forEach(([card, key], i) => {
    db.query("INSERT INTO card_repos (card_id, position, repo_key) VALUES (?, ?, ?)").run(
      card,
      i,
      key,
    );
  });
  db.close();
  return path;
}

describe("a store from version 85", () => {
  test("a card gets the repos of its worktrees on its newest Engineer's machine, that Engineer's repo first", () => {
    const store = openOrThrow(
      storeAt85(
        [
          ["A-1", "w1", "pp", 9_000],
          ["A-1", "w1", "acmeco", 8_000],
          ["A-1", "w1", "", 1_000],
          ["A-1", "w0", "old", 500],
        ],
        [
          ["A-1", "w0", "old", 100],
          ["A-1", "w1", "pp", 200],
        ],
      ),
    );
    expect(store.cardRepos("A-1")).toEqual(["pp", "acmeco"]);
    // Removing a worktree later does not change the stored membership.
    store.deleteWorktree("A-1", "w1", "pp");
    expect(store.cardRepos("A-1")).toEqual(["pp", "acmeco"]);
    store.close();
  });

  test("stale rows on another machine do not make a one-repo card several", () => {
    const store = openOrThrow(
      storeAt85(
        [
          ["A-1", "w0", "pp", 1_000],
          ["A-1", "w1", "acmeco", 8_000],
          ["B-1", "w1", "", 8_000],
          ["C-1", "w1", "pp", 8_000],
          ["C-1", "w1", "acmeco", 9_000],
        ],
        [
          ["A-1", "w0", "pp", 100],
          ["A-1", "w1", "acmeco", 200],
          ["B-1", "w1", "", 200],
        ],
      ),
    );
    expect(store.cardRepos("A-1")).toEqual([]);
    expect(store.cardRepos("B-1")).toEqual([]);
    // A card with no Engineer session gets no membership.
    expect(store.cardRepos("C-1")).toEqual([]);
    store.close();
  });

  test("with no worktree of the Engineer's own, the repos come in creation order", () => {
    const store = openOrThrow(
      storeAt85(
        [
          ["A-1", "w1", "pp", 9_000],
          ["A-1", "w1", "acmeco", 8_000],
        ],
        [["A-1", "w1", "other", 100]],
      ),
    );
    expect(store.cardRepos("A-1")).toEqual(["acmeco", "pp"]);
    store.close();
  });

  test("a stored membership is kept as it is", () => {
    const store = openOrThrow(
      storeAt85(
        [
          ["A-1", "w1", "pp", 7_000],
          ["A-1", "w1", "acmeco", 8_000],
        ],
        [["A-1", "w1", "pp", 100]],
        [
          ["A-1", "acmeco"],
          ["A-1", "x"],
        ],
      ),
    );
    expect(store.cardRepos("A-1")).toEqual(["acmeco", "x"]);
    store.close();
  });

  test("the Engineer's worktree is matched by a literal, case-sensitive path prefix", () => {
    const store = openOrThrow(
      storeAt85(
        [
          ["A-1", "w1", "foo_bar", 1_000],
          ["A-1", "w1", "fooXbar", 2_000],
          ["B-1", "w1", "PP", 1_000],
          ["B-1", "w1", "pp", 2_000],
          ["C-1", "w1", "a%b", 1_000],
          ["C-1", "w1", "aZb", 2_000],
        ],
        [
          ["A-1", "w1", "fooXbar", 100],
          ["B-1", "w1", "pp", 100],
          ["C-1", "w1", "aZb", 100],
        ],
      ),
    );
    expect(store.cardRepos("A-1")).toEqual(["fooXbar", "foo_bar"]);
    expect(store.cardRepos("B-1")).toEqual(["pp", "PP"]);
    expect(store.cardRepos("C-1")).toEqual(["aZb", "a%b"]);
    store.close();
  });

  test("the session's stored repo key marks its own repo, and equal times keep row order", () => {
    const store = openOrThrow(
      storeAt85(
        [
          ["A-1", "w1", "pp", 1_000],
          ["A-1", "w1", "acmeco", 2_000],
          ["B-1", "w1", "y", 5_000],
          ["B-1", "w1", "x", 5_000],
        ],
        [
          ["A-1", "w1", "elsewhere", 100, "acmeco"],
          // Two sessions start at the same time: the later row is the newest.
          ["B-1", "w0", "y", 100],
          ["B-1", "w1", "none", 100],
        ],
      ),
    );
    expect(store.cardRepos("A-1")).toEqual(["acmeco", "pp"]);
    expect(store.cardRepos("B-1")).toEqual(["y", "x"]);
    store.close();
  });

  test("a card that already landed gets its membership too", () => {
    const store = openOrThrow(
      storeAt85(
        [
          ["A-1", "w1", "pp", 1_000],
          ["A-1", "w1", "acmeco", 2_000],
          ["B-1", "w1", "pp", 1_000],
          ["B-1", "w1", "acmeco", 2_000],
        ],
        [
          ["A-1", "w1", "pp", 100],
          ["B-1", "w1", "pp", 100],
        ],
        [],
        [
          ["A-1", "commit"],
          ["B-1", "merged"],
        ],
      ),
    );
    expect(store.cardRepos("A-1")).toEqual(["pp", "acmeco"]);
    expect(store.cardRepos("B-1")).toEqual(["pp", "acmeco"]);
    store.close();
  });
});
