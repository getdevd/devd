import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
  id: name,
  name,
}));
const config = (startWithoutTl: boolean): Config =>
  ({
    connections: {
      c1: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K1",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p1: { repo: "o/one", connection: "c1" } },
    tick: { start_without_tl: startWithoutTl },
  }) satisfies Config;

async function readyMessages(startWithoutTl: boolean): Promise<number> {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "Todo", "a ready card", "## Goal\n\nx\n", { milestone: "M1" });
  const { factory } = fakeFactory({ c1: fake });
  await pollOnce({
    store,
    clock,
    config: config(startWithoutTl),
    env: { K1: "k" },
    tracker: factory,
  });
  const n = store.messagesOf(["tl:p1"]).filter((m) => m.message_kind === "card-ready").length;
  store.close();
  return n;
}

describe("quiet start", () => {
  test("a poll stores no ready message when start_without_tl is on", async () => {
    expect(await readyMessages(true)).toBe(0);
  });

  test("a poll stores one ready message when start_without_tl is off", async () => {
    expect(await readyMessages(false)).toBe(1);
  });

  test("an engineer-started message is a record that wakes no reader", () => {
    const clock = new FakeClock(1_000);
    const opened = Store.open(join(tempDir(), "d.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.addDevdMessage({
      kind: "engineer-started",
      type: "message",
      from: "tick",
      to: "tl:p1",
      text: "devd tick: started an Engineer; no reply needed",
    });
    expect(store.messagesOf(["tl:p1"])).toHaveLength(1);
    expect(store.pendingMessages(["tl:p1"])).toHaveLength(0);
    store.close();
  });
});
