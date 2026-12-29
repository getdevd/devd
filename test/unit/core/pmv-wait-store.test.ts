import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type PmvVerdictInput, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const card = CardId.parse("MOX-1");
const commit = "a".repeat(40);
const usage = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};
const row: PmvVerdictInput = { card_id: card, commit_sha: commit, verdict: "FAIL", criteria: "[]" };

function open(path: string) {
  const result = Store.open(path, new FakeClock(1000));
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

test("a failed second wait write rolls back the verdict, waits and events", () => {
  const path = join(tempDir(), "devd.db");
  const store = open(path);
  const raw = new Database(path);
  const wait: NonNullable<PmvVerdictInput["waits"]>[number] = {
    criterion: 1,
    kind: "release",
    version: "0.9.60",
  };
  expect(() => store.recordPmvVerdict({ ...row, waits: [wait] }, usage)).not.toThrow();
  expect(store.eventsOfKind("pmv.wait").map(({ data }) => data)).toEqual([
    { card, commit, ...wait },
  ]);
  const waits = () => raw.query("SELECT criterion, kind, version FROM pmv_waits").all();
  const events = store.listEvents();
  const replacement = { ...wait, criterion: 2 };
  expect(() =>
    store.recordPmvVerdict({ ...row, criteria: "[{}]", waits: [replacement, replacement] }, usage),
  ).toThrow("UNIQUE constraint failed");
  expect(store.getPmvVerdict(card, commit)?.criteria).toBe("[]");
  expect(waits()).toEqual([wait]);
  expect(store.listEvents()).toEqual(events);
  store.recordPmvVerdict({ ...row, verdict: "PASS" }, usage);
  expect(waits()).toEqual([]);
  raw.close();
  store.close();
});

function createLegacyHolds(db: Database) {
  db.run(`CREATE TABLE pmv_holds (
    card_id TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    dependency TEXT NOT NULL,
    held_at INTEGER NOT NULL,
    claimed_by TEXT,
    claimed_at INTEGER,
    PRIMARY KEY (card_id, commit_sha)
  ) STRICT`);
}

test("schema 81 preserves both legacy hold claims and existing waits", () => {
  const path = join(tempDir(), "devd.db");
  open(path).close();
  const raw = new Database(path);
  raw.run("DROP TABLE pmv_waits");
  raw.run(`CREATE TABLE pmv_waits (
    card_id TEXT NOT NULL, commit_sha TEXT NOT NULL, criterion INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('release', 'environment')),
    version TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (card_id, commit_sha, criterion)
  ) STRICT`);
  createLegacyHolds(raw);
  raw.run("INSERT INTO pmv_waits VALUES (?, ?, 0, 'release', '1.0.0', 30)", [card, commit]);
  raw.run("INSERT INTO pmv_holds VALUES (?, ?, 'MOX-8', 10, 'owner', 20)", [card, commit]);
  raw.run("INSERT INTO pmv_holds VALUES ('MOX-2', ?, 'MOX-9', 11, NULL, NULL)", [commit]);
  raw.run(
    "ALTER TABLE sessions DROP COLUMN repo_key; ALTER TABLE sessions DROP COLUMN clone_root; ALTER TABLE worktrees DROP COLUMN clone_root; ALTER TABLE worktrees DROP COLUMN retained",
  );
  raw.run("PRAGMA user_version = 80");
  const upgraded = open(path);
  try {
    expect(raw.query("SELECT name FROM sqlite_master WHERE name = 'pmv_holds'").get()).toBeNull();
    expect(raw.query("SELECT * FROM pmv_waits ORDER BY card_id, criterion, kind").all()).toEqual([
      {
        card_id: card,
        commit_sha: commit,
        criterion: 0,
        kind: "dependency",
        version: "migrated",
        at: 10,
        dependency: "MOX-8",
        claimed_by: "owner",
        claimed_at: 20,
      },
      {
        card_id: card,
        commit_sha: commit,
        criterion: 0,
        kind: "release",
        version: "1.0.0",
        at: 30,
        dependency: null,
        claimed_by: null,
        claimed_at: null,
      },
      {
        card_id: "MOX-2",
        commit_sha: commit,
        criterion: 0,
        kind: "dependency",
        version: "migrated",
        at: 11,
        dependency: "MOX-9",
        claimed_by: null,
        claimed_at: null,
      },
    ]);
    expect(() =>
      raw.run("UPDATE pmv_waits SET dependency = NULL WHERE kind = 'dependency'"),
    ).toThrow(/CHECK constraint/);
    expect(() =>
      raw.run("UPDATE pmv_waits SET dependency = 'MOX-8' WHERE kind = 'release'"),
    ).toThrow(/CHECK constraint/);
  } finally {
    upgraded.close();
    raw.close();
  }
});

test("a dependency hold replaces criterion waits, but clearing it preserves new waits", () => {
  const path = join(tempDir(), "devd.db");
  const store = open(path);
  const raw = new Database(path);
  const waits = () =>
    raw
      .query(
        "SELECT criterion, kind, dependency, claimed_by FROM pmv_waits ORDER BY criterion, kind",
      )
      .all();
  const release = { criterion: 1, kind: "release", version: "1.0.0" } satisfies NonNullable<
    PmvVerdictInput["waits"]
  >[number];
  const hold = { card_id: card, commit_sha: commit, dependency: "MOX-2" };
  const dependency = { criterion: 0, kind: "dependency", dependency: "MOX-2", claimed_by: null };
  try {
    store.recordPmvVerdict(
      { ...row, waits: [release, { criterion: 2, kind: "environment", version: "1.0.0" }] },
      usage,
    );
    // Schema 80 accepted criterion zero in SQLite even though the typed writer rejects it.
    raw.run(
      "INSERT INTO pmv_waits (card_id, commit_sha, criterion, kind, version, at) VALUES (?, ?, 0, 'release', 'legacy', 30)",
      [card, commit],
    );
    expect(store.holdPmv(hold)).toBe(true);
    expect(store.holdPmv(hold)).toBe(false);
    expect(store.getPmvVerdict(card, commit)).toBeNull();
    expect(raw.query("SELECT kind FROM pmv_waits").all()).toEqual([{ kind: "dependency" }]);
    expect(waits()).toEqual([dependency]);

    expect(store.claimPmvHold(card, commit, "owner", 600_000)).toBe(true);
    store.recordPmvVerdict({ ...row, waits: [release] }, usage);
    expect(store.getPmvVerdict(card, commit)?.verdict).toBe("FAIL");
    const storedRelease = { criterion: 1, kind: "release", dependency: null, claimed_by: null };
    expect(waits()).toEqual([{ ...dependency, claimed_by: "owner" }, storedRelease]);
    expect(store.pmvWaits(card, commit, row.criteria)).toEqual([release]);
    expect(store.clearPmvHold(card, commit, "other")).toBe(false);
    expect(store.clearPmvHold(card, commit, "owner")).toBe(true);
    expect(waits()).toEqual([storedRelease]);
  } finally {
    raw.close();
    store.close();
  }
});
