/** A blocker whose card key is not a tracker card is refused once, then left alone. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const config: Config = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/p", connection: "c" } },
};

describe("blocker of a key that is not a tracker card", () => {
  test("one refusal, no tick.error on the next 3 passes, blocker stays escalated", async () => {
    const clock = new FakeClock(START);
    const opened = Store.open(join(tempDir(), "d.db"), clock);
    if (!opened.ok) throw new Error("store");
    const store = opened.value;
    const fake = new FakeTracker([{ id: "todo", name: "Todo" }]);
    const { factory } = fakeFactory({ c: fake });
    const ctx = loose<TickCtx>({
      config,
      env: { K: "key" },
      tracker: factory,
      store,
      life: { clock },
      unlocked: <T>(body: () => Promise<T>) => body(),
      lockLost: null,
      failed: false,
      tally: { errors: 0, errorEvents: 0 },
      seams: {},
    });
    const b = openBlocker(store, {
      card: "unresolved_AGX-115",
      project: "p",
      cause: "stop-overdue",
      detail: "d",
      remedy: { kind: "none" },
      check: { kind: "holder-answer" },
    }).blocker;
    const errors = () => store.eventsOfKind("tick.error").length;
    const passes: number[] = [];
    for (let i = 0; i < 4; i++) {
      clock.advance(31 * MIN);
      await blockerPass(ctx);
      passes.push(errors());
    }
    expect(store.eventsOfKind("blocker.refused")).toHaveLength(1);
    expect(passes[0]).toBe(1);
    expect(passes).toEqual([1, 1, 1, 1]);
    expect(store.getBlocker(b.id)).toMatchObject({ state: "open", owner: "em" });
    expect(store.eventsOfKind("tick.blocker")).toHaveLength(4);
  });
});
