import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { accept, recordOverride } from "../../../src/flow/accept.ts";
import { buildConnection } from "../../../src/trackers/cards.ts";
import { moveStage } from "../../../src/trackers/stage.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("A-1");
const COMMIT = "a".repeat(40);
const HEAD = "b".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const UNIT = "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n";
const POST_MERGE = `${UNIT}C2 | kind: post-merge | actor: verifier | host: hq | output: /tmp/o | assert: Live.\n`;

function world(text = UNIT) {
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
  store.saveCardText({
    card_id: CARD,
    connection: "c",
    title: "T",
    description: text,
    saved_at: 1,
  });
  const built = buildConnection(
    {},
    {
      name: "c",
      connection: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "KEY",
        states: {
          ready: "Ready",
          in_progress: "In Progress",
          in_review: "In Review",
          done: "Done",
        },
      },
    },
    { KEY: "fixture" },
    fakeFactory({ c: tracker }).factory,
  );
  if (!built.ok) throw new Error(built.error.kind);
  const open = built.value;
  /** The reads and the merge of one ship pass, then the landing. */
  const shipped = () => {
    store.appendEvent("ship.checks-read", {
      card: CARD,
      head: HEAD,
      rule: "named",
      outcome: "merge",
      results: [],
    });
    store.appendEvent("ship.merged", {
      card: CARD,
      head: HEAD,
      merge_commit: COMMIT,
      no_environment: true,
    });
    store.recordLanding(CardId.parse(CARD), COMMIT);
    store.appendEvent("card.landed", { card: CARD, connection: "c" });
  };
  const verdict = (v: "PASS" | "FAIL") =>
    store.recordPmvVerdict(
      {
        card_id: CardId.parse(CARD),
        commit_sha: COMMIT,
        verdict: v,
        criteria: JSON.stringify([{ n: 1, verdict: v }]),
      },
      USAGE,
    );
  const run = (
    authority: "tick" | "decision" | "satisfied" | "merged",
    noEnvironmentNow?: boolean,
  ) =>
    accept({ store, clock }, open, CARD, authority, {
      actor: "tick",
      cause: "test",
      commit: COMMIT,
      ...(noEnvironmentNow === undefined ? {} : { noEnvironmentNow }),
    });
  const accepted = () => store.eventsOfKind("card.accepted");
  return { store, shipped, verdict, run, accepted, tracker, open };
}

test("a verifier PASS is stored as kind pass", async () => {
  const w = world();
  w.store.recordLanding(CardId.parse(CARD), COMMIT);
  w.store.appendEvent("card.landed", { card: CARD, connection: "c" });
  w.verdict("PASS");
  expect((await w.run("tick")).ok).toBe(true);
  expect(w.accepted()).toHaveLength(1);
  expect(w.accepted()[0]?.data).toMatchObject({ card: CARD, kind: "pass", commit: COMMIT });
});

test("failed criteria that are all waived are stored as kind waived", async () => {
  const w = world();
  w.store.recordLanding(CardId.parse(CARD), COMMIT);
  w.store.appendEvent("card.landed", { card: CARD, connection: "c" });
  w.verdict("FAIL");
  w.store.appendEvent("pmv.waived", {
    card: CARD,
    commit: COMMIT,
    criterion: 1,
    reason: "fixture",
    decision: "fixture",
  });
  expect((await w.run("tick")).ok).toBe(true);
  expect(w.accepted().map((e) => e.data.kind)).toEqual(["waived"]);
});

test("a closing override is stored as kind override", async () => {
  const w = world();
  w.store.recordLanding(CardId.parse(CARD), COMMIT);
  w.store.appendEvent("card.landed", { card: CARD, connection: "c" });
  recordOverride(w.store, CARD, "c", "cli", "fixture decision");
  expect((await w.run("decision")).ok).toBe(true);
  expect(w.accepted().map((e) => e.data.kind)).toEqual(["override"]);
});

test("a verified already-satisfied finish is stored as kind already-satisfied", async () => {
  const w = world();
  w.store.appendEvent("card.done", { card: CARD, satisfied: COMMIT });
  expect((await w.run("satisfied")).ok).toBe(true);
  expect(w.accepted().map((e) => e.data.kind)).toEqual(["already-satisfied"]);
});

test("a refused accept stores no card.accepted event", async () => {
  const w = world();
  w.store.recordLanding(CardId.parse(CARD), COMMIT);
  w.store.appendEvent("card.landed", { card: CARD, connection: "c" });
  expect((await w.run("tick")).ok).toBe(false);
  expect((await w.run("decision")).ok).toBe(false);
  expect((await w.run("merged", true)).ok).toBe(false);
  expect(w.accepted()).toEqual([]);
});

test("a merge with green checks is stored as merge-only with the read it rests on", async () => {
  const w = world();
  w.shipped();
  expect((await w.run("tick")).ok).toBe(false);
  expect((await w.run("merged", false)).ok).toBe(false);
  expect(w.accepted()).toEqual([]);
  expect((await w.run("merged", true)).ok).toBe(true);
  const read = w.store.eventWhere("ship.checks-read", { card: CARD }, "newest");
  expect(w.accepted()).toHaveLength(1);
  expect(w.accepted()[0]?.data).toMatchObject({
    kind: "merge-only",
    rule: "named",
    head: HEAD,
    checks_event: read?.id,
  });
  // The same landing accepted again appends nothing.
  expect((await w.run("merged", true)).ok).toBe(true);
  expect(w.accepted()).toHaveLength(1);
});

test("a card with a post-merge criterion is not accepted on its merge", async () => {
  const w = world(POST_MERGE);
  w.shipped();
  expect((await w.run("tick")).ok).toBe(false);
  expect((await w.run("merged", true)).ok).toBe(false);
  expect(w.accepted()).toEqual([]);
  expect(w.store.eventsOfKind("card.moved").filter((e) => e.data.state === "done")).toHaveLength(0);
});

test("a move the guard refuses stores no acceptance and keeps the landing task open", async () => {
  const w = world();
  w.shipped();
  w.store.openLandedCard(CARD, COMMIT);
  const moved = await moveStage(
    { store: w.store, clock: new FakeClock(1000) },
    w.open,
    CARD,
    "done",
    "test",
    {
      guard: () => "the landing changed",
      record: () => w.store.appendEvent("card.accepted", { card: CARD }),
    },
  );
  expect(moved.failure).toMatchObject({ kind: "refused" });
  expect(w.accepted()).toEqual([]);
  expect(w.store.cardLandingState(CARD)).toMatchObject({ state: "verifying" });
});
