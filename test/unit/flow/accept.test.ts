import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { accept, recordOverride } from "../../../src/flow/accept.ts";
import { landingState } from "../../../src/flow/acceptance.ts";
import { pmvRefusal } from "../../../src/sessions/done-readiness.ts";
import { buildConnection } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("A-1");
const COMMIT = "a".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
function world() {
  const clock = new FakeClock(1000);
  const db = Store.open(join(tempDir(), "devd.db"), clock);
  if (!db.ok) throw new Error(db.error.kind);
  const store = db.value;
  const tracker = new FakeTracker([
    { id: "review", name: "In Review" },
    { id: "done", name: "Done" },
  ]);
  tracker.put(CARD, "In Review");
  store.setCardStage(CARD, "todo", "in_review", "test");
  const connection: import("../../../src/core/config.ts").Connection = {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "KEY",
    states: { ready: "Ready", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  };
  const built = buildConnection(
    {},
    { name: "c", connection },
    { KEY: "fixture" },
    fakeFactory({ c: tracker }).factory,
  );
  if (!built.ok) throw new Error(built.error.kind);
  const cache = { store, clock };
  const land = (commit = COMMIT) => store.recordLanding(CardId.parse(CARD), commit);
  const verdict = (
    v: "PASS" | "FAIL",
    criteria = JSON.stringify([{ n: 1, verdict: v }]),
    commit = COMMIT,
  ) =>
    store.recordPmvVerdict(
      { card_id: CardId.parse(CARD), commit_sha: commit, verdict: v, criteria },
      USAGE,
    );
  const run = (authority: "tick" | "decision" = "tick") =>
    accept(cache, built.value, CARD, authority, {
      actor: "tick",
      cause: "test",
      commit: store.landingCommit(CardId.parse(CARD)) ?? COMMIT,
    });
  const done = () =>
    pmvRefusal({ ledger: { landingState: async (c) => ok(landingState(store, c)) } }, CARD);
  return { store, tracker, land, verdict, run, done };
}

test("no landing is allowed by devd done PR mode, but cannot automatically move to Done", async () => {
  const w = world();
  expect(await w.done()).toBeNull();
  expect((await w.run()).ok).toBe(false);
  expect(w.tracker.calls.filter((c) => c.op === "setState")).toHaveLength(0);
});

test("no verdict refuses; newest current-landing verdict is shared by tick and devd done", async () => {
  const w = world();
  w.land();
  expect((await w.run()).ok).toBe(false);
  expect(await w.done()).toContain("no PASS");
  w.verdict("PASS");
  expect(await w.done()).toBeNull();
  expect((await w.run()).ok).toBe(true);
  w.verdict("FAIL");
  expect(await w.done()).toContain("failed");
  expect((await w.run()).ok).toBe(false);
  w.verdict("PASS");
  expect(await w.done()).toBeNull();
  expect((await w.run()).ok).toBe(true);
  // The second PASS finds the card Done already: one move, no second event.
  const events = w.store.eventsOfKind("card.moved").filter((e) => e.data.state === "done");
  expect(events).toHaveLength(1);
  expect(events[0]?.data).toMatchObject({
    card: CARD,
    state: "done",
    connection: "c",
    from: "in_review",
    actor: "tick",
    cause: "test",
    commit: COMMIT,
  });
});

test("a waiver permits an ordinary failed criterion, never an unreadable one", async () => {
  const w = world();
  w.land();
  w.verdict("FAIL");
  w.store.appendEvent("pmv.waived", {
    card: CARD,
    commit: COMMIT,
    criterion: 1,
    reason: "fixture",
    decision: "fixture",
  });
  expect(await w.done()).toBeNull();
  expect((await w.run()).ok).toBe(true);
  w.verdict("FAIL", "not json");
  expect((await w.run()).ok).toBe(false);
});

test("a new landing invalidates the old PASS, waiver and explicit override", async () => {
  const w = world();
  w.land();
  w.verdict("PASS");
  recordOverride(w.store, CARD, "c", "cli", "explicit fixture decision");
  expect((await w.run("decision")).ok).toBe(true);
  const next = "b".repeat(40);
  w.land(next);
  expect((await w.run()).ok).toBe(false);
  expect((await w.run("decision")).ok).toBe(false);
  w.verdict("PASS", "[]", next);
  expect((await w.run()).ok).toBe(true);
  recordOverride(w.store, CARD, "c", "cli", "new landing decision");
  expect((await w.run("decision")).ok).toBe(true);
});

test("a new landing cannot use the verdict of the older one", async () => {
  const w = world();
  w.land();
  w.verdict("PASS");
  w.land("b".repeat(40));
  const result = await w.run();
  expect(result.ok).toBe(false);
  expect(w.tracker.calls.filter((c) => c.op === "setState")).toHaveLength(0);
  expect(w.store.eventsOfKind("card.moved").filter((e) => e.data.state === "done")).toHaveLength(0);
  expect(w.store.cardStage(CARD)).toBe("in_review");
});

test("an override on another tracker connection grants no Done authority", async () => {
  const w = world();
  w.land();
  recordOverride(w.store, CARD, "other", "cli", "another tracker decision");
  expect((await w.run("decision")).ok).toBe(false);
  expect(w.tracker.calls.filter((c) => c.op === "setState")).toHaveLength(0);
});

test("explicit waiver events win over stored note reasons", async () => {
  const w = world();
  w.land();
  w.verdict(
    "FAIL",
    JSON.stringify([
      { n: 1, verdict: "FAIL", evidence: "no environment is configured", waived: "pre-merge note" },
    ]),
  );
  w.store.appendEvent("pmv.waived", {
    card: CARD,
    commit: COMMIT,
    criterion: 1,
    reason: "explicit decision",
  });
  const { waivedReasons } = await import("../../../src/pmv/pmv.ts");
  expect(waivedReasons(w.store, CARD, COMMIT).get(1)).toBe("explicit decision");
  expect((await w.run()).ok).toBe(true);
});

test("an empty post-merge PASS records completion through tick", async () => {
  const w = world();
  w.land();
  expect((await w.run()).ok).toBe(false);
  w.verdict("PASS", "[]");
  expect((await w.run()).ok).toBe(true);
  expect(w.store.eventsOfKind("card.moved").at(-1)?.data).toMatchObject({
    actor: "tick",
    state: "done",
    commit: COMMIT,
  });
});
