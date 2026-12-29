import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "a".repeat(40);

test("a store from before CANNOT_JUDGE keeps its verdict rows and then accepts the new verdict", () => {
  const path = join(tempDir(), "d.db");
  const db = new Database(path, { create: true, strict: true });
  for (const m of MIGRATIONS.filter((x) => x.version < 107)) {
    db.run(m.sql);
    m.after?.(db, 0);
  }
  db.run("PRAGMA user_version = 106");
  db.run(
    `INSERT INTO pmv_verdicts (card_id, commit_sha, verdict, criteria, at, review_tool)
     VALUES ('A-1', '${SHA}', 'FAIL', '[{"n":1,"verdict":"FAIL","evidence":"e"}]', 9, 'tool')`,
  );
  expect(() =>
    db.run(
      `INSERT INTO pmv_verdicts (card_id, commit_sha, verdict, criteria, at)
       VALUES ('A-2', '${SHA}', 'CANNOT_JUDGE', '[]', 1)`,
    ),
  ).toThrow();
  db.close();

  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  const store = res.value;
  const kept = store.getPmvVerdict("A-1", SHA);
  expect(kept?.verdict).toBe("FAIL");
  expect(kept?.at).toBe(9);
  expect(kept?.review_tool).toBe("tool");
  store.close();

  const raw = new Database(path);
  let accepted = false;
  try {
    raw.run(
      `INSERT INTO pmv_verdicts (card_id, commit_sha, verdict, criteria, at)
       VALUES ('A-2', '${SHA}', 'CANNOT_JUDGE', '[]', 1)`,
    );
    accepted = true;
  } catch {
    accepted = false;
  }
  expect(accepted).toBe(true);
  expect(raw.query("SELECT COUNT(*) AS n FROM pmv_verdicts").get()).toEqual({ n: 2 });
  raw.close();
});
