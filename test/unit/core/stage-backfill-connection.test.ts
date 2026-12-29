import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { backfillStages } from "../../../src/tick/stage-backfill.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
const conn = (workspace: string): Connection => ({
  kind: "linear",
  workspace,
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});

describe("the stage backfill finds the connection of an old card", () => {
  test("a card with no move event and no tracker cache reads through the connection of its key's workspace", async () => {
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const tracker = new FakeTracker(STATES);
    const other = new FakeTracker(STATES);
    tracker.put("A-1", "Done", "old card", "", { project: "p", teamKey: "OLD" });
    // A card of this connection's workspace, never moved with a connection: no record names it.
    store.setCardStage("w_A-1", "todo", "todo", "seed");
    // A card of a workspace that no connection holds stays unread and eligible.
    store.setCardStage("zz_A-2", "todo", "todo", "seed");
    const config: Config = {
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      maxEngineers: 4,
      connections: { other: conn("x"), c: conn("w") },
      projects: { p: { repo: "/r/a", connection: "c" } },
    };
    const { factory } = fakeFactory({ c: tracker, other });
    const result = await backfillStages({
      store,
      clock,
      config,
      env: { K: "key" },
      factory,
    });
    expect(store.cardStage("w_A-1")).toBe("done");
    expect(store.cardStage("zz_A-2")).toBe("todo");
    expect(result).toMatchObject({ eligible: 2, read: 1, changed: 1, failed: 1, done: false });
    expect(other.calls).toEqual([]);
    store.close();
  });
});

describe("the stage backfill leaves history-only cards out", () => {
  test("an open card of the unresolved namespace is not eligible, so the step reports done without it", async () => {
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const tracker = new FakeTracker(STATES);
    tracker.put("A-1", "Done", "old card", "", { project: "p", teamKey: "OLD" });
    store.setCardStage("w_A-1", "todo", "todo", "seed");
    store.setCardStage("unresolved_AGX-9", "todo", "todo", "seed");
    const config: Config = {
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      maxEngineers: 4,
      connections: { c: conn("w") },
      projects: { p: { repo: "/r/a", connection: "c" } },
    };
    const { factory } = fakeFactory({ c: tracker });
    const result = await backfillStages({ store, clock, config, env: { K: "key" }, factory });
    expect(result).toMatchObject({ eligible: 1, read: 1, failed: 0, done: true });
    expect(store.cardStage("unresolved_AGX-9")).toBe("todo");
    store.close();
  });
});
