/**
 * The landing state of a card: `landing_state` and `task`, written by one handler, from the
 * landing to the verdict, and adopted by the tick for cards that landed before the migration.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { LATEST_SCHEMA_VERSION, Store } from "../../../src/core/store.ts";
import { adoptLandedCards } from "../../../src/tick/adopt-landed.ts";
import { tempDir } from "../../helpers/tmp.ts";

const X = "1".repeat(40);
const Y = "2".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

function open(path = join(tempDir("landing-state-"), "devd.db")) {
  const res = Store.open(path, new FakeClock(1_000));
  if (!res.ok) throw new Error(res.error.kind);
  return { store: res.value, path };
}

const Rows = z.array(z.record(z.string(), z.unknown()));

const dump = (path: string) => {
  const db = new Database(path, { readonly: true });
  const state = Rows.parse(db.query("SELECT * FROM landing_state ORDER BY card_id").all());
  const task = Rows.parse(db.query("SELECT * FROM task ORDER BY task_id").all());
  db.close();
  return { state, task };
};

const land = (s: Store, card: string, commit = X) => {
  s.appendEvent("card.landed", { card, connection: "c", commit });
};

describe("the migration", () => {
  test("adds both tables, and a reset user_version runs it again without error", () => {
    const { store, path } = open();
    store.close();
    const db = new Database(path, { strict: true });
    const version = z
      .object({ user_version: z.number() })
      .parse(db.query("PRAGMA user_version").get());
    expect(version.user_version).toBe(LATEST_SCHEMA_VERSION);
    const names = Rows.parse(
      db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all(),
    ).map((r) => r.name);
    expect(names).toContain("landing_state");
    expect(names).toContain("task");
    db.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION - 1}`);
    db.close();
    const again = open(path);
    again.store.close();
    expect(dump(path)).toEqual({ state: [], task: [] });
  });

  test("a pair outside the three is refused, and so is a second live task", () => {
    const { store, path } = open();
    store.close();
    const db = new Database(path, { strict: true });
    const bad = () =>
      db.run(
        "INSERT INTO landing_state (card_id, state, substate, seq, updated_at) VALUES ('A-1', 'done', 'landed', 1, 1)",
      );
    expect(bad).toThrow();
    const task = (id: string, state: string) =>
      db.run(
        `INSERT INTO task (task_id, card_id, kind, state, commit_sha, created_at)
         VALUES ('${id}', 'A-1', 'post-merge-verify', '${state}', '${X}', 1)`,
      );
    task("A-1:1:post-merge-verify", "open");
    expect(() => task("A-1:2:post-merge-verify", "running")).toThrow();
    expect(() => task("A-1:3:post-merge-verify", "closed")).not.toThrow();
    db.close();
  });
});

describe("the handler", () => {
  test("a landing opens the card once; claim, wrong seq, PASS and a second landing", () => {
    const { store, path } = open();
    land(store, "A-1");
    expect(store.openLandedCard("A-1", X).applied).toBe(true);
    expect(store.openLandedCard("A-1", X).applied).toBe(false);
    let d = dump(path);
    expect(d.state.length).toBe(1);
    expect(d.state[0]).toMatchObject({ state: "verifying", substate: "landed", seq: 1 });
    expect(d.task.map((t) => [t.task_id, t.state])).toEqual([["A-1:1:post-merge-verify", "open"]]);

    const stale = store.advanceCardState("A-1", 99, "verifying", "post-merge-verify", {
      commit: X,
      session: "s",
    });
    expect(stale.applied).toBe(false);
    expect(stale.row?.substate).toBe("landed");

    expect(store.claimLandedCard("A-1", X, "s1").applied).toBe(true);
    d = dump(path);
    expect(d.state[0]).toMatchObject({ state: "verifying", substate: "post-merge-verify" });
    expect(d.task[0]).toMatchObject({ state: "running", session_id: "s1", claimer: "verifier" });

    expect(store.openLandedCard("A-1", Y).applied).toBe(true);
    d = dump(path);
    expect(d.task.map((t) => [t.task_id, t.state])).toEqual([
      ["A-1:1:post-merge-verify", "void"],
      ["A-1:2:post-merge-verify", "open"],
    ]);
    expect(d.state[0]).toMatchObject({ substate: "landed", seq: expect.any(Number) });

    store.claimLandedCard("A-1", Y, "s2");
    expect(store.closeLandedCard("A-1", Y, "PASS").applied).toBe(true);
    d = dump(path);
    expect(d.state[0]).toMatchObject({ state: "done", substate: "verified" });
    expect(d.task.at(-1)).toMatchObject({ state: "closed", outcome: "PASS" });
  });

  test("a FAIL closes the task and leaves the card verifying", () => {
    const { store, path } = open();
    land(store, "A-1");
    store.openLandedCard("A-1", X);
    store.claimLandedCard("A-1", X, "s");
    store.closeLandedCard("A-1", X, "FAIL");
    const d = dump(path);
    expect(d.state[0]).toMatchObject({ state: "verifying", substate: "post-merge-verify" });
    expect(d.task[0]).toMatchObject({ state: "closed", outcome: "FAIL" });
  });

  test("the landing and the verdict of the store write the state", () => {
    const { store, path } = open();
    const card = CardId.parse("A-1");
    store.finishLanding({
      card_id: card,
      commit: X,
      repo: "/r/a",
      merge_time: 100,
      card_class: "1-3",
      connection: "c",
    });
    expect(dump(path).state[0]).toMatchObject({ state: "verifying", substate: "landed" });
    store.recordPmvVerdict(
      { card_id: card, commit_sha: X, verdict: "PASS", criteria: "[]" },
      USAGE,
    );
    expect(dump(path).state[0]).toMatchObject({ state: "done", substate: "verified" });
  });
});

describe("the adoption", () => {
  test("a landed card with no verdict, a PASS and a card.done; a second pass changes nothing", () => {
    const { store, path } = open();
    land(store, "A-1");
    store.recordLanding(CardId.parse("A-1"), X);
    land(store, "A-2");
    store.recordLanding(CardId.parse("A-2"), X);
    store.recordPmvVerdict(
      { card_id: CardId.parse("A-2"), commit_sha: X, verdict: "PASS", criteria: "[]" },
      USAGE,
    );
    land(store, "A-3");
    store.appendEvent("card.done", { card: "A-3", session: null });
    // The rows of the writers are dropped: these cards landed before the migration.
    const raw = new Database(path);
    raw.run("DELETE FROM landing_state");
    raw.run("DELETE FROM task");
    raw.close();

    adoptLandedCards({ store });
    const first = dump(path);
    expect(first.state.map((r) => [r.card_id, r.state, r.substate])).toEqual([
      ["A-1", "verifying", "landed"],
      ["A-2", "done", "verified"],
    ]);
    expect(first.task.filter((t) => t.card_id === "A-1").map((t) => t.state)).toEqual(["open"]);
    adoptLandedCards({ store });
    expect(dump(path)).toEqual(first);
  });
});
