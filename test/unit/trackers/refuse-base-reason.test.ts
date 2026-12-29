import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import * as acceptance from "../../../src/flow/acceptance.ts";
import { type OpenConnection, refuseCardContent } from "../../../src/trackers/cards.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const AC = "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.";
const COMMIT = "a".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

function world(baseState: string) {
  const db = Store.open(join(tempDir(), "devd.db"), new FakeClock(1000));
  if (!db.ok) throw new Error(db.error.kind);
  const store = db.value;
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "Todo", "t", AC);
  fake.put("A-2", baseState, "base", AC);
  fake.links.push({ blocker: "A-2", blocked: "A-1" });
  const open: OpenConnection = { name: "one", connection, tracker: fake, redact: (t) => t };
  const card = { id: "A-1", title: "t", description: AC };
  // The callback of the real callers. The base has no `outsideReason`, so the fix check reads
  // it off the module and falls back to the boolean there: the base then fails by assertion.
  const reason = (base: string): boolean | string | null => {
    const read: unknown = acceptance.outsideReason;
    return typeof read === "function"
      ? acceptance.outsideReason(store, base, open.name)
      : acceptance.outsideDone(store, base, open.name);
  };
  const refuse = () => refuseCardContent(open, card, reason);
  const land = () => store.recordLanding(CardId.parse("A-2"), COMMIT);
  const verdict = (criteria: unknown) =>
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-2"),
        commit_sha: COMMIT,
        verdict: "FAIL",
        criteria: JSON.stringify(criteria),
      },
      USAGE,
    );
  return { store, refuse, land, verdict };
}

test("a Done base with no PASS verdict names the missing verdict", async () => {
  const w = world("Done");
  w.land();
  const text = await w.refuse();
  expect(text).toContain("card A-1 waits for A-2: card A-2 has no PASS post-merge verdict");
  expect(text).toEndWith("; nothing was created\n");
  expect(text).not.toContain("(Done)");
});

test("a Done base with a failed criterion names the criterion", async () => {
  const w = world("Done");
  w.land();
  w.verdict([{ n: 3, verdict: "FAIL" }]);
  expect(await w.refuse()).toContain("criteria 3 failed or unanswered");
});

test("a Done base whose failed criteria are all waived is not refused", async () => {
  const w = world("Done");
  w.land();
  w.verdict([{ n: 1, verdict: "CANNOT_JUDGE" }]);
  w.store.appendEvent("pmv.waived", {
    card: "A-2",
    commit: COMMIT,
    criterion: 1,
    reason: "fixture",
    decision: "fixture",
  });
  expect(await w.refuse()).toBeNull();
});

test("a Todo base keeps the old line", async () => {
  const w = world("Todo");
  expect(await w.refuse()).toBe(
    "devd spawn: refused: card A-1 waits for A-2 (Todo); nothing was created\n",
  );
});
