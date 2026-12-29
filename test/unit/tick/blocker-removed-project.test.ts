/** A blocker of a project that left the config is skipped; a configured project's blocker keeps its rules. */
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

describe("blocker of a project that left the config", () => {
  test("is left open and unchanged, no step error; the configured one escalates", async () => {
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
    const open = (card: string, project: string) =>
      openBlocker(store, {
        card,
        project,
        cause: "stop-overdue",
        detail: "d",
        remedy: { kind: "none" },
        check: { kind: "holder-answer" },
      }).blocker;
    const gone = open("AGX-1", "acmeco");
    fake.put("AGX-2", "Todo");
    const kept = open("AGX-2", "p");
    for (const b of [gone, kept]) store.countBlockerDelivery(b.id, "tl");
    const before = JSON.stringify(store.getBlocker(gone.id));
    clock.advance(31 * MIN);
    await blockerPass(ctx);
    await blockerPass(ctx);
    const errors = store
      .eventsOfKind("tick.error")
      .filter((e) => JSON.stringify(e).includes("no project named"));
    expect(errors).toHaveLength(0);
    expect(JSON.stringify(store.getBlocker(gone.id))).toBe(before);
    expect(store.getBlocker(gone.id)?.state).toBe("open");
    expect(store.getBlocker(kept.id)).toMatchObject({ state: "open", owner: "em" });
  });
});
