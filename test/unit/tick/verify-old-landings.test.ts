/** A landing from before the card-key migration: seen again after the fold reset, but not ordered twice. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { encodeFoldState } from "../../../src/core/fold-state.parser.ts";
import { landingsFold } from "../../../src/core/folds/landings.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

type World = ReturnType<typeof world>;

const verdict = (w: World, v: "FAIL" | "CANNOT_JUDGE") =>
  w.store.recordPmvVerdict(
    {
      card_id: CardId.parse("A-1"),
      commit_sha: C1,
      verdict: v,
      criteria: JSON.stringify([{ n: 2, verdict: v, evidence: "not deployed" }]),
    },
    USAGE,
  );

/**
 * The landed card was recorded before the card-key migration: the store holds a fold row of the
 * old id form at schema 143. Opening it applies schema 144, which drops that row.
 */
function reopenedAfterMigration(w: World): void {
  const path = join(w.ctx.env.HOME ?? "", "devd.db");
  const raw = new Database(path);
  const state = new Map([
    ["c", { landed: new Map([["OLD-A-1", 1]]), finished: new Map<string, number>() }],
  ]);
  const last = raw.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()?.id ?? 0;
  raw.query("DELETE FROM event_folds").run();
  raw
    .query("INSERT INTO event_folds (name, version, last_id, state) VALUES ('landings', ?, ?, ?)")
    .run(landingsFold.version, last, encodeFoldState(landingsFold.encode(state)));
  raw.run("PRAGMA user_version = 143");
  raw.close();
  const opened = Store.open(path, w.clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  Object.assign(w.ctx, { store: opened.value });
  Object.assign(w.ctx.life, { store: opened.value });
}

const deferrals = (w: World) =>
  w.store.eventsOfKind("tick.deferral").filter((e) => e.data.stage === "verify");

describe("verifyLanded: landings from before the card-key migration", () => {
  test("a reopened landing with a CANNOT_JUDGE verdict gets one verifier", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    w.store.appendEvent("store.card-keys-migrated", {});
    verdict(w, "CANNOT_JUDGE");
    openBlocker(w.store, {
      card: "A-1",
      project: "p",
      cause: "criteria cannot be judged",
      detail: "criterion 2",
      remedy: { kind: "none" },
      check: { kind: "holder-answer" },
    });
    w.clock.advance(1000);
    w.store.appendEvent("verify.reopened", { card: "A-1", reason: "deployed", by: "tl" });
    reopenedAfterMigration(w);
    await w.run();
    expect(w.store.cardEventsOfKind("A-1", "verify.started")).toHaveLength(1);
    expect(w.live()).toContain("verifier");
  });

  test("a stored FAIL with no reopen after the landing gets no order and one deferral", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    w.store.appendEvent("store.card-keys-migrated", {});
    verdict(w, "FAIL");
    reopenedAfterMigration(w);
    await w.run();
    await w.run();
    expect(w.resumed).toEqual([]);
    expect(w.told).toEqual([]);
    expect(w.spawned).toEqual([]);
    expect(deferrals(w)).toHaveLength(1);
    expect(JSON.stringify(deferrals(w)[0]?.data)).toContain("A-1");
  });

  test("a FAIL after a reopen is handled as before", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    w.store.appendEvent("store.card-keys-migrated", {});
    w.store.appendEvent("verify.reopened", { card: "A-1", reason: "deployed", by: "tl" });
    reopenedAfterMigration(w);
    await w.run();
    verdict(w, "FAIL");
    await w.run();
    expect(w.resumed).toHaveLength(1);
    expect(deferrals(w)).toEqual([]);
  });

  test("a landing after the migration with a stored FAIL is handled as before", async () => {
    const w = world();
    w.engineer();
    w.store.appendEvent("store.card-keys-migrated", {});
    w.land(C1);
    await w.run();
    verdict(w, "FAIL");
    await w.run();
    expect(w.resumed).toHaveLength(1);
  });
});
