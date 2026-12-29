import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { accept, recordOverride } from "../../../src/flow/accept.ts";
import { buildConnection } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("A-1");
const COMMIT = "a".repeat(40);

function world() {
  const db = Store.open(join(tempDir(), "devd.db"), new FakeClock(1000));
  if (!db.ok) throw new Error(db.error.kind);
  const store = db.value;
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "done", name: "Done" },
  ]);
  tracker.put(CARD, "Todo");
  const built = buildConnection(
    {},
    {
      name: "c",
      connection: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "KEY",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    { KEY: "fixture" },
    fakeFactory({ c: tracker }).factory,
  );
  if (!built.ok) throw new Error(built.error.kind);
  store.recordLanding(CardId.parse(CARD), COMMIT);
  store.setCardStage(CARD, "todo", "done", "test");
  store.appendEvent("card.symptom-checked", {
    card: CARD,
    result: "not-fell",
    before: 1,
    after: 2,
  });
  store.setCardStage(CARD, "done", "todo", "symptom-unfallen");
  return { store, built: built.value };
}
const close = (w: ReturnType<typeof world>, override = true) => {
  if (override) recordOverride(w.store, CARD, "c", "cli", "false reopen");
  return accept({ store: w.store, clock: new FakeClock(1000) }, w.built, CARD, "decision", {
    actor: "cli",
    cause: "test",
    commit: COMMIT,
  });
};

test("a decision close succeeds after a spawn move followed the symptom reopen", async () => {
  const w = world();
  w.store.setCardStage(CARD, "todo", "in_progress", "spawn");
  expect((await close(w)).ok).toBe(true);
  expect(w.store.eventsOfKind("card.override")).toHaveLength(1);
  expect(w.store.eventsOfKind("card.override")[0]?.data.reason).toBe("false reopen");
});

test("a landing after the reopen refuses the close with the symptom text", async () => {
  const w = world();
  w.store.setCardStage(CARD, "todo", "in_progress", "spawn");
  w.store.recordLanding(CardId.parse(CARD), "b".repeat(40));
  w.store.appendEvent("card.landed", { card: CARD, connection: "c", commit: "b".repeat(40) });
  w.store.appendEvent("card.symptom-checked", {
    card: CARD,
    result: "not-fell",
    before: 1,
    after: 2,
  });
  const refused = await close(w, false);
  expect(refused.ok).toBe(false);
  expect(JSON.stringify(refused)).toContain("symptom number");
  expect(w.store.eventsOfKind("card.override")).toHaveLength(0);
});
