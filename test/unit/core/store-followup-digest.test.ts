import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function setup() {
  const path = join(tempDir(), "d.db");
  const res = Store.open(path, new FakeClock(1_000));
  if (!res.ok) throw new Error(res.error.kind);
  return { path, open: () => res.value };
}

function tellRows(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const rows = db
      .query("SELECT followup_id, message_id, told_at FROM followup_tells ORDER BY followup_id")
      .all();
    return z
      .array(
        z.strictObject({ followup_id: z.number(), message_id: z.number(), told_at: z.number() }),
      )
      .parse(rows);
  } finally {
    db.close();
  }
}

function seed(s: Store, n: number) {
  const ids: number[] = [];
  for (let i = 0; i < n; i++) ids.push(s.addFollowup("c1", "A-1", `t${i}`));
  s.appendEvent("card.done", { card: "A-1", session: "x" });
  return ids;
}

describe("recordFollowupTellDigest", () => {
  test("a follow-up dropped before the write is left out and has no row", () => {
    const t = setup();
    const s = t.open();
    const [a = -1, b = -1, c = -1] = seed(s, 3);
    s.dropFollowup("c1", b, "no");
    const items = [
      { id: a, line: "A" },
      { id: b, line: "B" },
      { id: c, line: "C" },
    ];
    expect(s.recordFollowupTellDigest("p1", items)).toBe(2);
    expect(s.messagesOf(["tl:p1"]).map((m) => m.text)).toEqual(["2 new follow-ups:\nA\nC"]);
    expect(tellRows(t.path).map((r) => r.followup_id)).toEqual([a, c]);
    expect(s.recordFollowupTellDigest("p1", items.slice(0, 2))).toBe(0);
    expect(s.messagesOf(["tl:p1"])).toHaveLength(1);
    s.close();
  });

  test("a follow-up told by another writer is left out and keeps its first row", () => {
    const t = setup();
    const s = t.open();
    const [a = -1, b = -1, c = -1] = seed(s, 3);
    expect(s.recordFollowupTellDigest("p1", [{ id: b, line: "B" }])).toBe(1);
    const first = tellRows(t.path);
    const all = [a, b, c].map((id) => ({ id, line: `line ${id}` }));
    expect(s.recordFollowupTellDigest("p1", all)).toBe(2);
    const msgs = s.messagesOf(["tl:p1"]);
    expect(msgs.map((m) => m.text)).toEqual(["B", `2 new follow-ups:\nline ${a}\nline ${c}`]);
    const rows = tellRows(t.path);
    expect(rows.find((r) => r.followup_id === b)).toEqual(first[0]);
    const shared = rows.filter((r) => r.message_id === msgs[1]?.id);
    expect(shared.map((r) => r.followup_id)).toEqual([a, c]);
    s.close();
  });

  test("no message when every follow-up is dropped or told", () => {
    const t = setup();
    const s = t.open();
    const [a = -1, b = -1] = seed(s, 2);
    s.dropFollowup("c1", a, "no");
    expect(s.recordFollowupTellDigest("p1", [{ id: b, line: "B" }])).toBe(1);
    const both = [a, b].map((id) => ({ id, line: "x" }));
    expect(s.recordFollowupTellDigest("p1", both)).toBe(0);
    expect(s.messagesOf(["tl:p1"])).toHaveLength(1);
    s.close();
  });

  test("a failed row write rolls back the message and every row", () => {
    const t = setup();
    const s = t.open();
    const ids = seed(s, 3);
    const db = new Database(t.path);
    db.run(
      `CREATE TRIGGER no_third BEFORE INSERT ON followup_tells WHEN NEW.followup_id = ${ids[2]}
       BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    db.close();
    expect(() =>
      s.recordFollowupTellDigest(
        "p1",
        ids.map((id) => ({ id, line: "x" })),
      ),
    ).toThrow("refused");
    expect(s.messagesOf(["tl:p1"])).toEqual([]);
    const check = new Database(t.path, { readonly: true });
    expect(check.query("SELECT COUNT(*) AS n FROM followup_tells").get()).toEqual({ n: 0 });
    check.close();
    s.close();
  });
});
