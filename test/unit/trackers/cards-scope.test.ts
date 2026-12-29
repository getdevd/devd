import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, type Owns } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { listCards, openConnection, readOpenCards } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { strictScope } from "../../helpers/scope.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-back", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-prog", name: "In Progress", type: "started" },
  { id: "s-rev", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];

function rig(owns: Owns | undefined, other?: Owns) {
  const parsed = Config.safeParse({
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "AGX",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: {
      p: { repo: "/r", connection: "c", teams: ["AGX", "MOX"], ...(owns ? { owns } : {}) },
      ...(other ? { q: { repo: "/r2", connection: "c", teams: ["AGX", "MOX"], owns: other } } : {}),
    },
  });
  if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
  const fake = new FakeTracker(STATES);
  fake.put("AGX-1", "Todo", "agent card");
  fake.put("MOX-1", "Todo", "human ticket");
  const open = openConnection(parsed.data, "p", { K: "k" }, fakeFactory({ c: fake }).factory);
  if (!open.ok) throw new Error(open.error.kind);
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.useScope(parsed.data);
  strictScope(store);
  // An old row of the purview table for the human ticket changes nothing.
  const raw = new Database(join(dir, "devd.db"));
  raw.run(
    "INSERT INTO purview (key, entered_by, added_by, at) VALUES ('MOX-1', 'created', 'cutover', 1)",
  );
  raw.close();
  const cache = { store, clock };
  return { open: open.value, cache, store, fake };
}

describe("two projects on one connection", () => {
  test("a project reads by its own owns, not by the union of the connection", async () => {
    const r = rig({ teams: ["MOX"] }, { teams: ["AGX"] });
    const listed = await listCards(r.cache, r.open, false);
    expect(listed.ok && listed.value.map((c) => c.id)).toEqual(["MOX-1"]);
  });
  test("a project with owns unset reads nothing though another project of the connection sets it", async () => {
    const r = rig(undefined, { teams: ["AGX"] });
    const listed = await listCards(r.cache, r.open, false);
    expect(listed.ok && listed.value).toEqual([]);
  });
});

describe("the readers", () => {
  test("a card outside the scope is not listed, not ready and has no stage row", async () => {
    const r = rig({ teams: ["AGX"] });
    const all = await listCards(r.cache, r.open, false);
    expect(all.ok && all.value.map((c) => c.id)).toEqual(["AGX-1"]);
    const ready = await listCards(r.cache, r.open, true);
    expect(ready.ok && ready.value.map((c) => c.id)).toEqual(["AGX-1"]);
    const open = await readOpenCards(r.cache, r.open);
    expect(open.ok).toBe(true);
    if (!open.ok) return;
    const next = await open.value.ready();
    expect(next.ok && next.value.map((c) => c.id)).toEqual(["AGX-1"]);
    // Both cards have a stage row; only the one in scope is listed.
    r.store.setCardStage("AGX-1", "todo", "backlog", "t");
    r.store.setCardStage("MOX-1", "todo", "backlog", "t");
    expect(r.store.listCardStages().map((s) => s.card)).toEqual(["AGX-1"]);
    expect(r.store.readyTrackerCards().map((c) => c.linear_id)).toEqual([]);
  });

  test("a display list keeps every card, and a read of an outside item still works", async () => {
    const r = rig({ teams: ["AGX"] });
    const shown = await listCards({ ...r.cache, display: true }, r.open, false);
    expect(shown.ok && shown.value.map((c) => c.id).sort()).toEqual(["AGX-1", "MOX-1"]);
    expect((await r.open.tracker.card(LinearId.parse("MOX-1"))).ok).toBe(true);
  });

  test("with owns unset no card is listed or ready, and a read of each still works", async () => {
    const r = rig(undefined);
    const all = await listCards(r.cache, r.open, false);
    expect(all.ok && all.value).toEqual([]);
    const ready = await listCards(r.cache, r.open, true);
    expect(ready.ok && ready.value).toEqual([]);
    expect(r.store.readyTrackerCards()).toEqual([]);
    expect(r.store.listCardStages()).toEqual([]);
    for (const id of ["AGX-1", "MOX-1"])
      expect((await r.open.tracker.card(LinearId.parse(id))).ok).toBe(true);
  });

  test("a card that was cached before, and now sits outside the scope, drops out", async () => {
    const r = rig({ teams: ["AGX"] });
    await listCards({ ...r.cache, display: true }, r.open, false);
    r.store.observeCardStage("AGX-1", "todo");
    r.store.observeCardStage("MOX-1", "todo");
    expect(r.store.readyTrackerCards().map((c) => String(c.linear_id))).toEqual(["AGX-1"]);
    // The next read shows the card in another project, and the readers follow.
    r.fake.put("AGX-1", "Todo", "agent card", "", { project: "x", projectId: "x" });
    r.store.useScope(
      Config.parse({
        connections: {
          c: {
            kind: "linear",
            workspace: "w",
            team: "AGX",
            api_key_env: "K",
            states: { ready: "Todo", in_progress: "P", in_review: "R", done: "D" },
          },
        },
        projects: { p: { repo: "/r", connection: "c", owns: { projects: ["demo 1.5"] } } },
      }),
    );
    expect(r.store.readyTrackerCards()).toEqual([]);
  });
});
