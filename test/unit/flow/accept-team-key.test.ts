import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { accept } from "../../../src/flow/accept.ts";
import { buildConnection } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "lower-workspace_MOX-3306";
const COMMIT = "a".repeat(40);

test("accept asks the tracker for the team key MOX, never for the connection-prefixed one", async () => {
  const clock = new FakeClock(1000);
  const db = Store.open(join(tempDir(), "devd.db"), clock);
  if (!db.ok) throw new Error(db.error.kind);
  const store = db.value;
  const tracker = new FakeTracker([
    { id: "review", name: "In Review" },
    { id: "done", name: "Done" },
  ]);
  tracker.put(LinearId.parse("MOX-3306"), "In Review");
  const asked: (string | undefined)[] = [];
  const states = tracker.states.bind(tracker);
  // A listed team that is not the connection's own forces the per-team lookup.
  tracker.states = async (team?: string) => {
    asked.push(team);
    const all = await states();
    return all.ok ? { ok: true, value: all.value.map((s) => ({ ...s, team: "OTHER" })) } : all;
  };
  const built = buildConnection(
    {},
    {
      name: "c",
      connection: {
        kind: "linear",
        workspace: "lower-workspace",
        team: "MOX",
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
  store.recordLanding(CardId.parse(KEY), COMMIT);
  store.recordPmvVerdict(
    {
      card_id: CardId.parse(KEY),
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  // The caller names `from` but not `currentId`: the path the finish and satisfied steps use.
  await accept({ store, clock }, built.value, KEY, "tick", {
    actor: "tick",
    cause: "test",
    commit: COMMIT,
  });
  expect(asked.filter((t) => t !== undefined)).toEqual(["MOX"]);
});
