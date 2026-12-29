import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { moveStage } from "../../../src/trackers/stage.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { strictScope } from "../../helpers/scope.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const keyless: Parameters<typeof moveStage>[1] = {
  name: "c",
  connection: { kind: "linear", workspace: "w", team: "AGX", api_key_env: "K", states },
  keyless: true,
};

test("a worker with no row of the card does not judge the owns scope of a move", async () => {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.useScope({
    connections: { c: keyless.connection },
    projects: { p: { connection: "c", owns: { teams: ["AGX"] } } },
  });
  strictScope(store);
  const fake = new FakeTracker([]);
  for (const card of ["AGX-1", "SBY-2", "MOX-3"]) {
    const moved = await moveStage({ store, clock }, keyless, card, "in_review", "review");
    expect(moved.failure).toBeNull();
    expect(moved.changed).toBe(true);
    expect(store.cardStage(card)).toBe("in_review");
  }
  expect(fake.calls).toEqual([]);
});
