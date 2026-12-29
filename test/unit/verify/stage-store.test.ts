import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import {
  MIGRATIONS,
  Store,
  type VerificationRow,
  type VerifyStage,
} from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const id = (c: string) => c.repeat(40);
const A = CardId.parse("MOX-1");
const B = CardId.parse("MOX-2");
const STAGES: readonly VerifyStage[] = ["static", "full"];

function row(card: CardId, base: string, tree: string, at: number): VerificationRow {
  return {
    card_id: card,
    base_commit: base,
    tree_id: tree,
    passed: true,
    verified_at: at,
    result: { at },
  };
}

function open(path: string) {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

describe("verification stages", () => {
  test("rows for two bases, two cards and two trees with the same other keys all survive", () => {
    const s = open(join(tempDir(), "d.db"));
    const keys: [CardId, string, string][] = [
      [A, id("a"), id("1")],
      [A, id("b"), id("1")],
      [B, id("a"), id("1")],
      [A, id("a"), id("2")],
    ];
    for (const stage of STAGES) {
      keys.forEach(([c, b, t], i) => {
        s.putVerification(row(c, b, t, i + (stage === "full" ? 100 : 0)), stage);
      });
    }
    for (const stage of STAGES) {
      const got = keys.map(([c, b, t]) => s.getVerification(c, b, t, stage)?.verified_at);
      expect(got).toEqual(keys.map((_, i) => i + (stage === "full" ? 100 : 0)));
    }
    s.close();
  });

  test("stages, trees, bases and cards stay apart, and both stages of one key coexist", () => {
    const s = open(join(tempDir(), "d.db"));
    s.putVerification(row(A, id("a"), id("1"), 1), "static");
    expect(s.getVerification(A, id("a"), id("1"), "static")?.verified_at).toBe(1);
    expect(s.getVerification(A, id("a"), id("1"), "full")).toBeNull();
    s.putVerification(row(A, id("a"), id("2"), 2), "full");
    expect(s.getVerification(A, id("a"), id("2"), "static")).toBeNull();
    expect(s.getVerification(A, id("a"), id("1"))).toBeNull();
    s.putVerification(row(A, id("a"), id("1"), 3), "full");
    expect(s.getVerification(A, id("a"), id("1"), "static")?.verified_at).toBe(1);
    expect(s.getVerification(A, id("a"), id("1"), "full")?.verified_at).toBe(3);
    expect(s.getVerification(A, id("b"), id("1"), "static")).toBeNull();
    expect(s.getVerification(B, id("a"), id("1"), "static")).toBeNull();
    s.close();
  });

  test("the default stage is full", () => {
    const s = open(join(tempDir(), "d.db"));
    s.putVerification(row(A, id("a"), id("1"), 1));
    expect(s.getVerification(A, id("a"), id("1"), "full")?.verified_at).toBe(1);
    expect(s.getVerification(A, id("a"), id("1"), "static")).toBeNull();
    s.close();
  });

  test("a migrated row is full and also answers static; a new full row does not", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path);
    for (const m of MIGRATIONS.filter((x) => x.version < 58)) {
      db.run(m.sql);
      m.after?.(db, 5_000);
      db.run(`PRAGMA user_version = ${m.version}`);
    }
    db.query(
      `INSERT INTO verifications (card_id, base_commit, tree_id, passed, verified_at, result)
       VALUES ('MOX-1', $b, $t, 1, 7, '{}')`,
    ).run({ b: id("a"), t: id("1") });
    db.close();
    const s = open(path);
    expect(s.getVerification(A, id("a"), id("1"))?.verified_at).toBe(7);
    expect(s.getVerification(A, id("a"), id("1"), "full")?.verified_at).toBe(7);
    expect(s.getVerification(A, id("a"), id("1"), "static")?.verified_at).toBe(7);
    s.putVerification(row(A, id("a"), id("2"), 8), "full");
    expect(s.getVerification(A, id("a"), id("2"), "static")).toBeNull();
    s.putVerification(row(A, id("a"), id("1"), 9), "static");
    expect(s.getVerification(A, id("a"), id("1"), "static")?.verified_at).toBe(9);
    s.close();
  });
});
