/** A landed card the verifier pass skips leaves one deferral note that names it. */
import { describe, expect, test } from "bun:test";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { TickCallError } from "../../../src/tick/calls.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const STATES = [
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-review", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** Two landed cards, P (A-1) and Q (A-2); the fetch of the second landing meets `cause()`. */
function twoLandings(cause: () => string) {
  const w = world();
  const fake = new FakeTracker(STATES);
  Object.assign(w.ctx, { tracker: fakeFactory({ c: fake }).factory });
  const text = w.store.latestCardText("A-1");
  let fetches = 0;
  Object.assign(w.ctx.seams, {
    fetchOrigin: async () => {
      fetches++;
      if (fetches > 1) throw new TickCallError(cause(), true);
    },
  });
  for (const id of ["A-1", "A-2"]) {
    fake.put(id, "In Review", `card ${id}`, "", {});
    w.store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "T",
      description: text?.description ?? "",
      saved_at: 1,
    });
    const card = CardId.parse(id);
    const session = crypto.randomUUID();
    w.store.insertSession({
      session_id: session,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: session,
      cwd: "/r",
      status: "running",
      started_at: 1_000,
    });
    w.runner.status_.set(session, "running");
    w.store.recordMerge({
      card_id: card,
      repo: Object.values(w.ctx.config.projects ?? {})[0]?.repo ?? "",
      merge_time: 1,
      card_class: "1-3",
    });
    w.clock.advance(60_000);
    w.store.appendEvent("card.landed", {
      card: id,
      connection: "c",
      seq: 1,
      commit: C1,
      repos: [],
    });
    w.store.recordLanding(card, C1);
  }
  const notes = () =>
    w.store.eventsOfKind("tick.deferral").filter((e) => e.data.stage === "verify");
  return { w, notes };
}

describe("a skipped landing leaves a note", () => {
  test("C1: the note names the skipped card and no other", async () => {
    const t = twoLandings(() => "the pass budget ended");
    await t.w.run();
    const notes = t.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0]?.data.card).toBe("A-2");
    expect(t.w.errors()).toHaveLength(0);
  });

  test("C2: one note for one cause over three passes; a new cause adds one", async () => {
    let cause = "the pass budget ended";
    const t = twoLandings(() => cause);
    for (let i = 0; i < 3; i++) await t.w.run();
    expect(t.notes().filter((e) => e.data.card === "A-2")).toHaveLength(1);
    cause = "a quota ended";
    await t.w.run();
    expect(t.notes().filter((e) => e.data.card === "A-2")).toHaveLength(2);
  });
});
