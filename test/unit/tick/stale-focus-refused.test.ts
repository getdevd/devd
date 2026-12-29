import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { landedNoVerifier } from "../../../src/tick/landed-stuck.ts";
import { type FlagWritten, newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { staleCards } from "../../../src/tick/stale.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const MIN = 60_000;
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
  const card = (id: string, parent?: string) =>
    fake.put(id, "In Progress", "card", "", { project: "p", ...(parent ? { parent } : {}) });
  card("A-1", "A-10"); // child of the current step
  card("A-4"); // child of no focus epic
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
  const flags = () => store.eventsOfKind("tick.flag").map((e) => e.data);
  const stale = async () => {
    await staleCards(ctx, "p", []);
    clock.advance(7 * HOUR);
    await staleCards(ctx, "p", []);
    return flags().filter((f) => String(f.text).includes("no Engineer and no landing for 6 h"));
  };
  const landed = async (card: string) => {
    store.appendEvent("card.landed", { card, connection: "c", commit: "abc" });
    clock.advance(40 * MIN);
    const out: FlagWritten[] = [];
    await landedNoVerifier(ctx, "p", out);
    return flags().filter((f) => String(f.text).includes("no live verifier") && f.card === card);
  };
  return { store, stale, landed };
}

const FOCUS = ["A-10", "A-11"];

describe("a card the focus rule holds gets no stall notice", () => {
  test("C1: an In Progress card outside both steps is not flagged and opens no spell", async () => {
    const r = rig(FOCUS);
    const out = (await r.stale()).filter((f) => f.card === "A-4");
    expect(out).toHaveLength(0);
    expect(
      r.store.eventsOfKind("tick.stale-seen").filter((e) => e.data.card === "A-4"),
    ).toHaveLength(0);
  });

  test("C2: a landed card outside the focus is not flagged", async () => {
    const r = rig(FOCUS);
    expect(await r.landed("A-4")).toHaveLength(0);
  });

  test("C3: the child of the current step is flagged, and so is any card with no focus list", async () => {
    const r = rig(FOCUS);
    expect((await r.stale()).filter((f) => f.card === "A-1")).toHaveLength(1);
    expect(await r.landed("A-1")).toHaveLength(1);
    const none = rig(null);
    expect((await none.stale()).map((f) => f.card).sort()).toEqual(["A-1", "A-4"]);
    expect(await none.landed("A-4")).toHaveLength(1);
  });
});
