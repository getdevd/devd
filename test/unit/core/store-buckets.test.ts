import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import {
  MIGRATIONS,
  type NewSession,
  type SessionBuckets,
  Store,
} from "../../../src/core/store.ts";
import * as reader from "../../../src/sessions/claude/buckets.ts";
import { bucketTable } from "../../helpers/bucket-table.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENG = "11111111-1111-4111-8111-111111111111";
const TL = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";

function open(path = join(tempDir(), "devd.db")): Store {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

function session(session_id: string, role: NewSession["role"], card_id: string): NewSession {
  return {
    session_id,
    name: `${role}:${card_id}:${session_id.slice(0, 4)}`,
    role,
    card_id,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: `h-${session_id.slice(0, 4)}`,
    cwd: "/w",
    status: "running",
    started_at: 7_000,
  };
}

/** A table whose bucket number `i` has distinct figures, shifted by `base`. */
const table = (base: number): SessionBuckets =>
  bucketTable((_name, i) => {
    const n = base + i;
    return {
      turns: n,
      input_tokens: n * 10,
      cache_read_tokens: n * 100,
      cache_creation_tokens: n * 1000,
      output_tokens: n * 10000,
    };
  });

describe("session buckets", () => {
  test("the schema requires exactly the twelve names the transcript reader fills", async () => {
    const { SessionBuckets } = await import("../../../src/core/store.ts");
    expect(SessionBuckets).toBeDefined();
    const names = [
      "verify",
      "review",
      "ship",
      "pmv",
      "test-run",
      "git",
      "devd",
      "wait",
      "other",
      "file",
      "other-tool",
      "no-tool",
    ];
    expect<readonly string[]>([...reader.BUCKET_NAMES]).toEqual(names);
    expect<readonly string[]>(SessionBuckets.keyof().options).toEqual(names);
    expect(SessionBuckets.safeParse(table(1)).success).toBe(true);
    for (const name of names) {
      const rest = Object.fromEntries(Object.entries(table(1)).filter(([key]) => key !== name));
      expect([name, SessionBuckets.safeParse(rest).success]).toEqual([name, false]);
    }
  });

  test("migration 30 adds the table with the stated columns", () => {
    const path = join(tempDir(), "devd.db");
    open(path).close();
    const db = new Database(path);
    const cols = db.query<{ name: string; type: string; notnull: number; pk: number }, []>(
      "PRAGMA table_info(session_buckets)",
    );
    expect(cols.all().map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ["session_id", "TEXT", 1, 1],
      ["bucket", "TEXT", 1, 2],
      ["turns", "INTEGER", 1, 0],
      ["input_tokens", "INTEGER", 1, 0],
      ["cache_read_tokens", "INTEGER", 1, 0],
      ["cache_creation_tokens", "INTEGER", 1, 0],
      ["output_tokens", "INTEGER", 1, 0],
    ]);
    expect(MIGRATIONS.some((m) => m.version === 30)).toBe(true);
    db.close();
  });

  test("recording twice leaves only the second table", () => {
    const s = open();
    s.insertSession(session(ENG, "engineer", "A-1"));
    expect(typeof s.recordSessionBuckets).toBe("function");
    s.recordSessionBuckets(ENG, table(1));
    s.recordSessionBuckets(ENG, table(2));
    expect(s.cardBuckets("A-1")).toEqual(table(2));
    s.close();
  });

  test("a card's buckets are the exact sums over its sessions of every role", () => {
    const s = open();
    s.insertSession(session(ENG, "engineer", "A-1"));
    s.insertSession(session(TL, "tl", "A-1"));
    expect(typeof s.recordSessionBuckets).toBe("function");
    s.insertSession(session(OTHER, "engineer", "A-2"));
    s.recordSessionBuckets(ENG, table(1));
    s.recordSessionBuckets(TL, table(5));
    s.recordSessionBuckets(OTHER, table(50));
    const sum = s.cardBuckets("A-1");
    for (const [i, name] of reader.BUCKET_NAMES.entries()) {
      const a = 1 + i;
      const b = 5 + i;
      expect(sum?.[name]).toEqual({
        turns: a + b,
        input_tokens: (a + b) * 10,
        cache_read_tokens: (a + b) * 100,
        cache_creation_tokens: (a + b) * 1000,
        output_tokens: (a + b) * 10000,
      });
    }
    expect(s.cardBuckets("A-2")).toEqual(table(50));
    expect(s.cardBuckets("A-3")).toBeNull();
    s.close();
  });
});
