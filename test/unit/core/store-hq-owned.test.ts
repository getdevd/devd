import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import * as storeModule from "../../../src/core/store.ts";
import { CardRow, type NewSession, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const card = (id: string) =>
  CardRow.parse({
    card_id: id,
    repo: "o/devd",
    card_class: null,
    spawn_time: 1,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
const CARD = card("MOX-1");
const SESSION: NewSession = {
  session_id: "00000000-0000-4000-8000-000000000001",
  name: "eng:MOX-1",
  role: "engineer",
  card_id: "MOX-1",
  project: "devd",
  machine: "w1",
  runtime: "claude",
  handle: "h",
  cwd: "/w",
  status: "running",
  started_at: 1,
};
const USAGE = { input_tokens: 1, cache_read_tokens: 1, cache_creation_tokens: 1, output_tokens: 1 };
const OWNED = "owned by HQ";

function open(path: string, hqOwned?: readonly string[]): Store {
  const res = Store.open(path, new FakeClock(1_000), hqOwned === undefined ? {} : { hqOwned });
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

describe("a store opened with hqOwned", () => {
  test("aborts an insert and an update on cards, and a delete on a guarded table", () => {
    const path = join(tempDir(), "d.db");
    const plain = open(path);
    plain.upsertCard(CARD);
    plain.insertSession(SESSION);
    plain.close();

    const guarded = open(path, ["cards", "sessions"]);
    expect(() => guarded.upsertCard(card("MOX-2"))).toThrow(OWNED);
    expect(() =>
      guarded.recordPmvVerdict(
        { card_id: CARD.card_id, commit_sha: "a".repeat(40), verdict: "PASS", criteria: "c" },
        USAGE,
      ),
    ).toThrow(OWNED);
    expect(() => guarded.deleteSession(SESSION.session_id)).toThrow(OWNED);
    // Nothing changed.
    expect(guarded.listCards()).toEqual([CARD]);
    expect(guarded.getCard(CARD.card_id)?.input_tokens).toBeNull();
    expect(guarded.getSession(SESSION.session_id)).not.toBeNull();
    guarded.close();
  });

  test("the triggers abort an insert, an update and a delete on cards, and keep the row", () => {
    const path = join(tempDir(), "d.db");
    open(path).close();
    const db = new Database(path, { strict: true });
    db.run("INSERT INTO cards (card_id, repo, spawn_time) VALUES ('MOX-1', 'o/devd', 1)");
    expect(storeModule.guardHqOwned).toBeDefined();
    storeModule.guardHqOwned(db, ["cards"]);
    const writes = [
      "INSERT INTO cards (card_id, repo, spawn_time) VALUES ('MOX-2', 'o/devd', 1)",
      "UPDATE cards SET repo = 'other'",
      "DELETE FROM cards",
    ];
    for (const sql of writes) expect(() => db.run(sql)).toThrow(OWNED);
    expect(db.query("SELECT repo FROM cards").all()).toEqual([{ repo: "o/devd" }]);
    db.close();
  });

  test("the abort names the table and the verb", () => {
    const guarded = open(join(tempDir(), "d.db"), ["cards"]);
    expect(() => guarded.upsertCard(CARD)).toThrow("table cards is owned by HQ; use devd hq-store");
    guarded.close();
  });

  test("reads on a guarded table, and reads and writes on any other table, succeed", () => {
    const path = join(tempDir(), "d.db");
    const guarded = open(path, ["cards"]);
    expect(guarded.listCards()).toEqual([]);
    guarded.appendEvent("test.event", { n: 1 });
    expect(guarded.listEvents()).toHaveLength(1);
    guarded.close();
  });

  test("a second connection to the file with no option can write the table", () => {
    const path = join(tempDir(), "d.db");
    const guarded = open(path, ["cards"]);
    const other = open(path);
    other.upsertCard(CARD);
    expect(guarded.listCards()).toHaveLength(1);
    other.close();
    guarded.close();
    // The file keeps no trigger: a later plain open writes too.
    const later = open(path);
    later.upsertCard(card("MOX-2"));
    expect(later.listCards()).toHaveLength(2);
    later.close();
  });

  test("a name that is no table of the schema fails the open", () => {
    const res = Store.open(join(tempDir(), "d.db"), new FakeClock(1), { hqOwned: ["cardz"] });
    expect(res.ok).toBe(false);
  });
});

describe("without the option", () => {
  test("nothing is aborted, and HQ_OWNED as shipped leaves the other tables open", () => {
    const plain = open(join(tempDir(), "d.db"));
    plain.upsertCard(CARD);
    plain.close();
    expect(storeModule.HQ_OWNED).toEqual([
      "lead_policy_snapshots",
      "ship_landings",
      "pmv_verdicts",
      "pmv_waits",
      "review_verdicts",
      "review_budgets",
      "spec_evidence_attempts",
      "outcomes",
      "finding_waivers",
      "finding_replies",
      "base_red",
    ]);
    const shipped = open(join(tempDir(), "d.db"), storeModule.HQ_OWNED);
    shipped.upsertCard(CARD);
    shipped.insertSession(SESSION);
    shipped.deleteSession(SESSION.session_id);
    expect(() =>
      shipped.startSpecEvidenceAttempt({
        card: "MOX-2",
        project: "example",
        environment: "staging",
        binding: "scope",
        draft_sha256: "draft",
      }),
    ).toThrow("owned by HQ");
    expect(shipped.listCards()).toHaveLength(1);
    shipped.close();
  });

  test("every name in HQ_OWNED is a table of the schema", () => {
    const path = join(tempDir(), "d.db");
    open(path).close();
    const db = new Database(path, { readonly: true });
    const tables = z
      .array(z.strictObject({ name: z.string() }))
      .parse(db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all())
      .map((r) => r.name);
    db.close();
    expect(storeModule.HQ_OWNED).toBeDefined();
    for (const name of storeModule.HQ_OWNED) expect(tables).toContain(name);
  });
});
