/** A card held by the symptom check is released when a later read of its query shows a fall. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store, type SymptomExec } from "../../../src/core/store.ts";
import { accept, symptomHeld } from "../../../src/flow/accept.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { symptomPass } from "../../../src/tick/symptom.ts";
import { buildConnection } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const COMMIT = "a".repeat(40);
const QUERY = "select count(*) from events where kind = 'sym.x'";
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

function world() {
  const clock = new FakeClock(1_800_000_000_000);
  const dir = tempDir();
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const reads = { count: 0, timeout: false };
  const exec: SymptomExec = async (path, query, now) => {
    reads.count++;
    if (reads.timeout) return { out: "", errText: "", code: null, killed: true };
    const db = new Database(path, { readonly: true });
    const rows = db.query(query).all({ $now: now });
    db.close();
    return {
      out: JSON.stringify(
        rows.map((r) => Object.values(z.record(z.string(), z.unknown()).parse(r))),
      ),
      errText: "",
      code: 0,
      killed: false,
    };
  };
  store.symptomExec = exec;
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const connection: Connection = {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "K",
    states: { ready: "Todo", in_progress: "Todo", in_review: "Todo", done: "Done" },
  };
  const tracker = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  const { factory } = fakeFactory({ c: tracker });
  const ctx: TickCtx = {
    config: {
      connections: { c: connection },
      projects: { p: { repo: "/r", connection: "c" } },
    },
    env: { K: "k" },
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: never,
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: never,
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  /** A card that landed, was read at `before`, was found not fallen, reopened and ended done. */
  const hold = (card: string, before: number, query = QUERY) => {
    const landing = store.appendEvent("card.landed", { card, connection: "c", commit: COMMIT });
    store.appendEvent("card.symptom-read", {
      card,
      landing,
      commit: COMMIT,
      query,
      before,
    });
    store.appendEvent("card.symptom-checked", {
      card,
      landing,
      commit: COMMIT,
      before,
      after: before + 1,
      result: "not-fell",
    });
    store.appendEvent("card.moved", { card, state: "todo", cause: "symptom-unfallen" });
    store.appendEvent("card.done", { card });
    openBlocker(store, {
      card,
      project: "p",
      cause: "symptom-done-no-landing",
      detail: "d",
      remedy: { kind: "none" },
      check: { kind: "holder-answer" },
    });
    clock.advance(2 * HOUR);
  };
  const open = (card: string) =>
    store
      .listBlockers({ card })
      .filter((b) => b.cause === "symptom-done-no-landing" && b.closed_at === null).length;
  return { store, ctx, clock, reads, hold, open, tracker, connection };
}

test("a fallen number releases the card and closes its blocker; a flat one keeps both", async () => {
  const w = world();
  w.hold("A-1", 3);
  w.hold("A-2", 3, "select count(*) from events where kind = 'sym.flat'");
  // The query reads 0 for the first card and 3 (the baseline) for the second.
  w.store.symptomExec = async (_path, query) => ({
    out: query === QUERY ? "[[0]]" : "[[3]]",
    errText: "",
    code: 0,
    killed: false,
  });
  await symptomPass(w.ctx, "p");
  expect(symptomHeld(w.store, "A-1")).toBe(false);
  expect(w.open("A-1")).toBe(0);
  expect(symptomHeld(w.store, "A-2")).toBe(true);
  expect(w.open("A-2")).toBe(1);
  // A later pass does not open the blocker of the released card again.
  w.clock.advance(2 * HOUR);
  await symptomPass(w.ctx, "p");
  expect(w.open("A-1")).toBe(0);
});

test("a read within an hour of the last one does not run the query", async () => {
  const w = world();
  w.hold("A-1", 3);
  w.store.symptomExec = async () => {
    w.reads.count++;
    return { out: "[[3]]", errText: "", code: 0, killed: false };
  };
  await symptomPass(w.ctx, "p");
  expect(w.reads.count).toBe(1);
  w.clock.advance(HOUR / 2);
  await symptomPass(w.ctx, "p");
  expect(w.reads.count).toBe(1);
  w.clock.advance(HOUR);
  await symptomPass(w.ctx, "p");
  expect(w.reads.count).toBe(2);
});

test("a read that times out keeps the hold and blocker; a later fall releases", async () => {
  const w = world();
  w.hold("A-1", 3);
  w.store.symptomExec = async () => {
    w.reads.count++;
    return { out: "", errText: "", code: null, killed: true };
  };
  await symptomPass(w.ctx, "p");
  expect(symptomHeld(w.store, "A-1")).toBe(true);
  expect(w.open("A-1")).toBe(1);
  // A failed read is paced like any other: no second query within the hour.
  await symptomPass(w.ctx, "p");
  expect(w.reads.count).toBe(1);
  w.clock.advance(2 * HOUR);
  w.store.symptomExec = async () => ({ out: "[[0]]", errText: "", code: 0, killed: false });
  await symptomPass(w.ctx, "p");
  expect(symptomHeld(w.store, "A-1")).toBe(false);
  expect(w.open("A-1")).toBe(0);
});

test("a released card still needs its verifier verdict to reach Done", async () => {
  const w = world();
  const card = LinearId.parse("A-1");
  w.hold("A-1", 3);
  // The ship landing row gives accept its commit. The card's landing event stays the original one,
  // so the card is held by the no-new-landing rule until the tick releases it.
  const landingEvent = w.store.newestLandingLenient(card)?.id;
  w.store.recordLanding(CardId.parse(card), COMMIT);
  expect(symptomHeld(w.store, card)).toBe(true);
  w.tracker.put(card, "Todo");
  w.store.setCardStage(card, "todo", "in_review", "test");
  const built = buildConnection(
    {},
    { name: "c", connection: w.connection },
    { K: "k" },
    fakeFactory({ c: w.tracker }).factory,
  );
  if (!built.ok) throw new Error(built.error.kind);
  w.clock.advance(2 * HOUR);
  w.store.symptomExec = async () => ({ out: "[[0]]", errText: "", code: 0, killed: false });
  await symptomPass(w.ctx, "p");
  expect(symptomHeld(w.store, card)).toBe(false);
  expect(w.store.newestLandingLenient(card)?.id).toBe(landingEvent);
  const run = () =>
    accept({ store: w.store, clock: w.clock }, built.value, card, "tick", {
      actor: "tick",
      cause: "test",
      commit: COMMIT,
    });
  const noVerdict = await run();
  expect(noVerdict.ok).toBe(false);
  if (!noVerdict.ok) expect(JSON.stringify(noVerdict.error)).toContain("no PASS");
  w.store.recordPmvVerdict(
    {
      card_id: CardId.parse(card),
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    USAGE,
  );
  expect((await run()).ok).toBe(true);
});
