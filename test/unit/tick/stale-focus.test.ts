import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { staleCards } from "../../../src/tick/stale.ts";
import type { CardExtra } from "../../../src/trackers/memory.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function rig(focus: string[] | null) {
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
  const card = (id: string, state: string, extra: CardExtra) =>
    fake.put(id, state, "card", "", { project: "p", ...extra });
  // A-1: child of the current step. A-2: unblocked child of the next step.
  // A-3: blocked child of the next step. A-4: child of no focus epic.
  card("A-1", "In Progress", { parent: "A-10" });
  card("A-2", "In Progress", { parent: "A-11" });
  card("A-3", "In Progress", {
    parent: "A-11",
    blockedBy: [{ id: LinearId.parse("A-9"), done: false }],
  });
  card("A-4", "In Progress", {});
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
      projects: {
        p: { repo: "/r", connection: "c", ...(focus === null ? {} : { focus_epic: focus }) },
      },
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
  const flagged = () => store.eventsOfKind("tick.flag").map((e) => e.data.card);
  const clears = () => store.eventsOfKind("tick.stale-clear").map((e) => e.data.card);
  return { store, run, flagged, clears, staleCards: () => staleCards(ctx, "p", []), clock };
}

describe("the 6 h notice and the focus step", () => {
  test("flags a child of the current step and an unblocked child of the next step only", async () => {
    const r = rig(["A-10", "A-11"]);
    await r.run();
    expect(r.flagged().sort()).toEqual(["A-1", "A-2"]);
  });

  test("clears the open spell of a blocked next-step card and of a card of no focus epic", async () => {
    const r = rig(["A-10", "A-11"]);
    for (const card of ["A-3", "A-4"])
      r.store.appendEvent("tick.stale-seen", { project: "p", card });
    await r.staleCards();
    expect(r.clears().sort()).toEqual(["A-3", "A-4"]);
  });

  test("with no focus epics every card is flagged", async () => {
    const r = rig(null);
    await r.run();
    expect(r.flagged().sort()).toEqual(["A-1", "A-2", "A-3", "A-4"]);
  });
});
