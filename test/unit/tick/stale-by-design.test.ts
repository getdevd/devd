import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { staleCards } from "../../../src/tick/stale.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function rig() {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const o = Store.open(join(dir, "devd.db"), clock);
  if (!o.ok) throw new Error(o.error.kind);
  const store = o.value;
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "In Progress", "card", "", { project: "p" });
  const { factory } = fakeFactory({ c: fake });
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config: {
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r", connection: "c" } },
    },
    env: { K: "k" },
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    tell: never,
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  /** Two passes 6 h apart: the first opens the spell, the second may flag. */
  const run = async () => {
    await staleCards(ctx, "p", []);
    clock.advance(6 * HOUR);
    await staleCards(ctx, "p", []);
    return store.eventsOfKind("tick.flag").length;
  };
  return { store, run };
}

describe("the 6 h notice for a started card with no Engineer", () => {
  test("skips a card whose blocker waits on the EM", async () => {
    const r = rig();
    const { blocker } = r.store.openBlocker({
      card: "A-1",
      project: "p",
      cause: "c",
      detail: "d",
      remedy_kind: "none",
      remedy: "",
      recheck: '{"kind":"holder-answer"}',
    });
    r.store.moveBlocker(blocker.id, blocker.seq, "open", "em", "test");
    expect(await r.run()).toBe(0);
  });

  test("skips a card with an open owner need", async () => {
    const r = rig();
    addOwnerNeed(r.store, {
      card: "A-1",
      what: "a key",
      env: null,
      machine: "hq",
      project: "p",
      by: "eng:A-1",
    });
    expect(await r.run()).toBe(0);
  });

  test("flags a card with neither record, once", async () => {
    const r = rig();
    expect(await r.run()).toBe(1);
    expect(await r.run()).toBe(1);
  });
});
