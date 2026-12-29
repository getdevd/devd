/** The stall check skips a started card with no Engineer that waits for a slot or lies outside the focus list. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { observeIdleCards, observeStalls, openBlocker } from "../../../src/tick/blocker.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const EPIC = "A-100";
const OUTSIDE = ["A-1", "A-2", "A-3", "A-4"];
const INSIDE = ["A-11", "A-12", "A-13", "A-14"];
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  fake.projectList = [{ id: "pid", name: "p", url: "u" }];
  const put = (id: string, parent?: string) =>
    fake.put(id, "In Progress", `card ${id}`, "", {
      project: "p",
      projectId: "pid",
      ...(parent === undefined ? {} : { parent }),
    });
  for (const id of OUTSIDE) put(id);
  for (const id of INSIDE) put(id, EPIC);
  const config: Config = {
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
    projects: { p: { repo: "/r", connection: "c", focus_epic: EPIC } },
  };
  const { factory } = fakeFactory({ c: fake });
  const made = openConnection(config, "p", { K: "k" }, factory);
  if (!made.ok) throw new Error("connection");
  return { clock, store, open: made.value, fake };
}
type World = ReturnType<typeof world>;

/** One pass of the idle observer; with `focus` it knows the connection, as the tick does. */
async function pass(
  w: World,
  cards: readonly string[],
  slotHeld: readonly string[] = [],
  focus = true,
) {
  const held = new Set(slotHeld);
  w.store.beginPass("p");
  await observeIdleCards(
    { store: w.store },
    "p",
    cards,
    held,
    focus ? { open: w.open, slotHeld: held } : undefined,
  );
  w.store.endPass("p");
}

/** A first pass marks the cards; one at 61 minutes is the pass that may open. */
async function twice(w: World, cards: readonly string[], slotHeld: readonly string[] = []) {
  await pass(w, cards, slotHeld);
  w.clock.advance(61 * MIN);
  await pass(w, cards, slotHeld);
}
const stalls = (w: World) => w.store.listBlockers().filter((b) => b.cause === "stall");

describe("a started card with no Engineer that waits by design opens no stall blocker", () => {
  test("A: four cards outside the focus list open nothing", async () => {
    const w = world();
    await twice(w, OUTSIDE);
    expect(stalls(w)).toHaveLength(0);
  });

  test("B: the same four cards inside the focus list open four", async () => {
    const w = world();
    await twice(w, INSIDE);
    expect(stalls(w).map((b) => b.card)).toEqual(INSIDE);
  });

  test("C: a card inside the focus list that waits for a slot opens nothing", async () => {
    const w = world();
    await twice(w, ["A-11"], ["A-11"]);
    expect(stalls(w)).toHaveLength(0);
  });

  test("D: a running Engineer with no progress for 61 minutes opens one", () => {
    const w = world();
    w.store.insertSession({
      session_id: "s-1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "s-1",
      cwd: "/w",
      status: "running",
      started_at: START,
    });
    for (const _ of [0, 1]) {
      w.store.beginPass("p");
      observeStalls({ store: w.store }, "p");
      w.store.endPass("p");
      w.clock.advance(61 * MIN);
    }
    expect(stalls(w).map((b) => b.card)).toEqual(["A-1"]);
  });
});

describe("a stall blocker that the new rule skips is closed in the pass", () => {
  test("outside the focus list and waits for a slot; another cause stays open", async () => {
    const w = world();
    // The old rule: no connection is known, so every card opens.
    const cards = ["A-1", "A-2", "A-3", "A-11", "A-12", "A-13"];
    await pass(w, cards, [], false);
    w.clock.advance(61 * MIN);
    await pass(w, cards, [], false);
    expect(stalls(w)).toHaveLength(6);
    openBlocker(w.store, {
      card: "A-1",
      project: "p",
      cause: "verifier-config-gap",
      detail: "d",
      remedy: { kind: "none" },
      check: { kind: "verifier-moved" },
    });
    await pass(w, cards, ["A-11", "A-12"]);
    const open = w.store.listBlockers();
    expect(open.filter((b) => b.cause === "stall").map((b) => b.card)).toEqual(["A-13"]);
    expect(open.filter((b) => b.cause !== "stall").map((b) => b.card)).toEqual(["A-1"]);
    const closed = w.store
      .eventsOfKind("blocker.closed")
      .map((e) => `${e.data.card}: ${e.data.fact}`);
    expect(closed).toEqual([
      "A-1: outside the focus list",
      "A-2: outside the focus list",
      "A-3: outside the focus list",
      "A-11: waits for a slot",
      "A-12: waits for a slot",
    ]);
  });
});
