import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { lastCardOpen } from "../../../src/poll/gate-drift.ts";
import {
  buildConnection,
  isClosedState,
  listOpenGraph,
  type OpenConnection,
  readOpenCards,
} from "../../../src/trackers/cards.ts";
import { sharedReads } from "../../../src/trackers/shared-reads.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CONNECTION: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

/** A team with a closed state that is neither the done state nor the canceled state by name. */
const STATES = [
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-progress", name: "In Progress", type: "started" },
  { id: "s-review", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
  { id: "s-duplicate", name: "Duplicate", type: "duplicate" },
];
const OPEN_IDS = ["s-todo", "s-progress", "s-review"];

/** One card in each state: C-1 in Todo … C-6 in Duplicate. */
function team() {
  const fake = new FakeTracker(STATES);
  STATES.forEach((s, i) => {
    fake.put(`C-${i + 1}`, s.name);
  });
  const { factory } = fakeFactory({ c: fake });
  const built = buildConnection({}, { name: "c", connection: CONNECTION }, { K: "key" }, factory);
  if (!built.ok) throw new Error(built.error.kind);
  return { fake, open: built.value };
}

const requested = (fake: FakeTracker) =>
  fake.calls.flatMap((c) => (c.op === "cardsInStates" ? [[...c.stateIds].sort()] : []));

describe("isClosedState", () => {
  const open: Pick<OpenConnection, "connection"> = { connection: CONNECTION };

  test("a state typed completed or canceled is closed, whatever its name", () => {
    expect(isClosedState(open, { name: "Duplicate", type: "canceled" })).toBe(true);
    expect(isClosedState(open, { name: "Duplicate", type: "duplicate" })).toBe(true);
    expect(isClosedState(open, { name: "Triage", type: "triage" })).toBe(false);
    expect(isClosedState(open, { name: "Shipped", type: "completed" })).toBe(true);
    expect(isClosedState(open, { name: "In Progress", type: "started" })).toBe(false);
  });

  test("a state without a type keeps the name rule", () => {
    expect(isClosedState(open, { name: "Done" })).toBe(true);
    expect(isClosedState(open, { name: "Canceled" })).toBe(true);
    expect(isClosedState(open, { name: "Duplicate" })).toBe(false);
  });
});

describe("the open-card reads skip a closed state by its type", () => {
  test("listOpenGraph requests only the open states and has no Duplicate card", async () => {
    const { fake, open } = team();
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_800_000_000_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const graph = await listOpenGraph(opened.value, open);
    if (!graph.ok) throw new Error(graph.error.kind);
    expect(requested(fake)).toEqual([[...OPEN_IDS].sort()]);
    expect(graph.value.nodes.map((n) => String(n.id))).toEqual(["C-1", "C-2", "C-3"]);
  });

  test("readOpenCards requests only the open states; its graph and views hold no Duplicate card", async () => {
    const { fake, open } = team();
    const dir = tempDir();
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const read = await readOpenCards({ store: opened.value, clock }, open);
    if (!read.ok) throw new Error(read.error.kind);
    expect(requested(fake)).toEqual([[...OPEN_IDS].sort()]);
    expect(read.value.graph.map((n) => String(n.id))).toEqual(["C-1", "C-2", "C-3"]);
    expect(read.value.inState("Duplicate").map(String)).toEqual([]);
    expect(read.value.inState("Todo").map(String)).toEqual(["C-1"]);
  });

  test("the shared read of the open states never asks for the Duplicate state", async () => {
    const fake = new FakeTracker(STATES);
    const { factory } = fakeFactory({ c: fake });
    const tracker = sharedReads(factory)("c", CONNECTION, "key");
    expect((await tracker.states()).ok).toBe(true);
    expect((await tracker.cardsInStates(OPEN_IDS)).ok).toBe(true);
    expect(requested(fake)).toEqual([[...OPEN_IDS].sort()]);
  });
});

test("the gate-drift check reads a filed card in Linear's duplicate type as closed", async () => {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  fake.put("C-6", "Duplicate");
  fake.put("C-2", "In Progress");
  store.appendEvent("gate.cut-filed", { project: "p", card: "C-6" });
  store.appendEvent("gate.cut-filed", { project: "q", card: "C-2" });
  expect(await lastCardOpen(store, "p", fake)).toEqual({ open: false });
  expect(await lastCardOpen(store, "q", fake)).toEqual({ open: true });
});
