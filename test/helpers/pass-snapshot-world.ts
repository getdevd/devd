import type { Config } from "../../src/core/config.ts";
import { TickCalls } from "../../src/tick/calls.ts";
import { ChangedCards } from "../../src/tick/changed-cards.ts";
import type { TickCtx } from "../../src/tick/pass.ts";
import { sharedReads } from "../../src/trackers/shared-reads.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { C1, world } from "./verify-landed-world.ts";

/** The states of the stand-in tracker: a Duplicate state of closed type sits beside Done. */
const SNAP_STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-dup", name: "Duplicate", type: "duplicate" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
export const CLOSED_IDS = new Set(["s-done", "s-dup", "s-canceled"]);

/**
 * A tick world for the pass snapshot: one connection holding two projects, 200 closed cards, 20
 * open ones, a parent whose children are all closed and a landed card with no closeout. `pass()`
 * makes the context of a new pass: its own calls, card cache and change cursor.
 */
export function snapWorld(opts: { shared?: boolean } = {}) {
  const w = world(C1, null);
  const fake = new FakeTracker(SNAP_STATES);
  fake.clock = w.clock;
  for (let i = 1; i <= 200; i++)
    fake.put(`K-${i}`, i % 3 === 0 ? "Duplicate" : i % 5 === 0 ? "Canceled" : "Done");
  for (let i = 1; i <= 20; i++) fake.put(`O-${i}`, "Todo");
  fake.put("P-1", "In Progress");
  for (const k of ["K-1", "K-2"]) fake.put(k, "Done", `card ${k}`, "", { parent: "P-1" });
  fake.put("A-1", "In Review");
  // The children are Done in devd's own stage too: that stage decides the parent.
  for (const k of ["K-1", "K-2"]) w.store.setCardStage(`w_${k}`, "todo", "done", "test");
  const { factory: plain } = fakeFactory({ c: fake });
  // The poll wraps the factory in the shared reads, and the pass wraps that.
  const factory = opts.shared === true ? sharedReads(plain) : plain;
  const repo = w.ctx.config.projects?.p?.repo ?? "";
  const config: Config = {
    ...w.ctx.config,
    projects: { p: { repo, connection: "c" }, q: { repo, connection: "c" } },
  };
  const connection = config.connections?.c;
  if (connection === undefined) throw new Error("the world has no connection c");
  const pass = (): { ctx: TickCtx; calls: TickCalls } => {
    const calls = new TickCalls(w.clock);
    calls.cardCache = new ChangedCards(w.store, w.clock, w.clock.now());
    // A write of the pass is later than the pass's start, as it is in real time.
    w.clock.advance(1);
    return { ctx: { ...w.ctx, config, calls, tracker: calls.tracker(factory) }, calls };
  };
  /** The pass's tracker for the connection, as a step opens it. */
  const trackerOf = (ctx: TickCtx) => ctx.tracker("c", connection, "k");
  /** The calls that read a set with a closed state, with no changed-since time. */
  const closedListReads = () =>
    fake.calls.filter(
      (c) =>
        c.op === "cardsInStates" &&
        c.updatedSince === undefined &&
        c.stateIds.some((id) => CLOSED_IDS.has(id)),
    ).length;
  const openListReads = () =>
    fake.calls.filter(
      (c) =>
        c.op === "cardsInStates" &&
        c.updatedSince === undefined &&
        c.stateIds.length > 0 &&
        c.stateIds.every((id) => !CLOSED_IDS.has(id)),
    ).length;
  const cardReads = () => fake.calls.filter((c) => c.op === "card").length;
  return { w, fake, pass, trackerOf, closedListReads, openListReads, cardReads };
}
