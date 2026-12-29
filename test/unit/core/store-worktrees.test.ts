import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type CardRow, LATEST_SCHEMA_VERSION, MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function openOrThrow(path: string, clock = new FakeClock(5_000)): Store {
  const res = Store.open(path, clock);
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

const card = (id: string, over: Partial<CardRow> = {}): CardRow => ({
  card_id: CardId.parse(id),
  repo: "example-handle2/one",
  card_class: null,
  spawn_time: 1_000,
  merge_time: null,
  wall_time_ms: null,
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
  ...over,
});

const worktree = {
  card_id: "A-1",
  machine: "hq",
  path: "/r/.devd/worktrees/A-1",
  branch: "devd/A-1",
  created_at: 7_000,
};

describe("worktrees table", () => {
  test("migration 9 adds the worktrees table", () => {
    expect(MIGRATIONS.find((m) => m.version === 9)?.sql).toContain("CREATE TABLE worktrees");
  });

  test("a version 7 database with sessions and cards moves to the latest version and keeps every row", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path, { create: true, strict: true });
    db.run("PRAGMA synchronous = OFF");
    for (const m of MIGRATIONS.filter((m) => m.version <= 7)) db.run(m.sql);
    db.run("PRAGMA user_version = 7");
    db.run(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
        cwd, status, started_at)
       VALUES ('s-1', 'eng:A-1', 'engineer', 'A-1', NULL, 'hq', 'claude', 'u1', '/w/A-1',
        'running', 7000),
       ('s-2', 'tl:p1', 'tl', NULL, 'p1', 'hq', 'claude', 'u2', '/w', 'gone', 8000)`,
    );
    db.run(
      `INSERT INTO cards (card_id, repo, card_class, spawn_time, merge_time, wall_time_ms,
        input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens)
       VALUES ('A-1', 'example-handle2/one', NULL, 1000, NULL, NULL, NULL, NULL, NULL, NULL),
       ('A-2', 'example-handle2/one', '1-3', 1000, 9000, 8000, 1, 2, 3, 4)`,
    );
    db.close();

    const store = openOrThrow(path);
    expect(store.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(store.listSessions().map((s) => [s.session_id, s.name, s.status, s.cwd])).toEqual([
      ["s-1", "eng:A-1", "running", "/w/A-1"],
      ["s-2", "tl:p1", "gone", "/w"],
    ]);
    expect(store.listCards()).toEqual([
      card("A-1"),
      card("A-2", {
        card_class: "1-3",
        merge_time: 9_000,
        wall_time_ms: 8_000,
        input_tokens: 1,
        cache_read_tokens: 2,
        cache_creation_tokens: 3,
        output_tokens: 4,
      }),
    ]);
    expect(store.listWorktrees()).toEqual([]);
    store.close();
  });

  test("a worktree row survives a reopen; a second record keeps the first; delete removes it", () => {
    const path = join(tempDir(), "devd.db");
    const first = openOrThrow(path);
    first.recordWorktree(worktree);
    first.recordWorktree({ ...worktree, created_at: 9_000 });
    first.close();
    const store = openOrThrow(path);
    expect(store.listWorktrees()).toEqual([worktree]);
    expect(store.eventsOfKind("worktree.replaced")).toEqual([]);
    expect(store.getWorktree("A-1", "hq")).toEqual(worktree);
    expect(store.getWorktree("A-1", "other")).toBeNull();
    store.deleteWorktree("A-1", "hq");
    expect(store.listWorktrees()).toEqual([]);
    store.close();
  });

  test("a record at another path replaces the row and an event names the old path", () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    store.recordWorktree(worktree);
    const moved = {
      ...worktree,
      path: "/s/.devd/worktrees/A-1",
      branch: "devd/A-1-b",
      clone_root: "/s",
      created_at: 9_000,
    };
    store.recordWorktree(moved);
    expect(store.listWorktrees()).toEqual([moved]);
    expect(store.eventsOfKind("worktree.replaced").map((e) => e.data)).toEqual([
      {
        card: "A-1",
        machine: "hq",
        repo_key: "",
        old_path: "/r/.devd/worktrees/A-1",
        path: "/s/.devd/worktrees/A-1",
      },
    ]);
    store.close();
  });

  test("a retained record at the same path marks the row retained and writes no event", () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    store.recordWorktree(worktree);
    store.recordWorktree({ ...worktree, retained: true, clone_root: "/r", created_at: 9_000 });
    expect(store.listWorktrees()).toEqual([{ ...worktree, retained: true, clone_root: "/r" }]);
    expect(store.eventsOfKind("worktree.replaced")).toEqual([]);
    store.close();
  });

  test("cardEvents returns only the card's events, oldest first", () => {
    const clock = new FakeClock(5_000);
    const store = openOrThrow(join(tempDir(), "devd.db"), clock);
    store.appendEvent("card.blocked", { card: "A-1", reason: "why" });
    store.appendEvent("card.done", { card: "A-2" });
    clock.advance(10);
    store.appendEvent("card.done", { card: "A-1" });
    expect(store.cardEvents("A-1").map((e) => [e.kind, e.at])).toEqual([
      ["card.blocked", 5_000],
      ["card.done", 5_010],
    ]);
    store.close();
  });
});
