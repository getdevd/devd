import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { trackerByKind } from "../../../src/trackers/file.ts";
import { scopedFactory } from "../../../src/trackers/scope.ts";
import { applyStageProjections } from "../../../src/trackers/stage.ts";
import type { Tracker, TrackerFactory } from "../../../src/trackers/tracker.ts";
import { strictScope } from "../../helpers/scope.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

/** HQ with a file tracker that counts each state write, and a project that owns team AGX. */
function hq(cached: readonly string[]) {
  const clock = new FakeClock(1_800_000_000_000);
  const dir = tempDir("hq-scope-");
  const file = join(dir, "tracker.json");
  writeFileSync(
    file,
    JSON.stringify({
      id_prefix: "AGX",
      states: [
        { id: "s1", name: "Backlog", type: "backlog" },
        { id: "s2", name: "Todo", type: "unstarted" },
        { id: "s3", name: "In Progress", type: "started" },
        { id: "s4", name: "In Review", type: "started" },
        { id: "s5", name: "Done", type: "completed" },
      ],
      cards: ["AGX-1", "SBY-2", "SBY-3"].map((id) => ({ id, title: id, state: "Backlog" })),
    }),
  );
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const config: Config = {
    connections: { f: { kind: "file", file, states } },
    projects: { p: { repo: "x/p", connection: "f", owns: { teams: "AGX" } } },
  };
  store.useScope(config);
  strictScope(store);
  // HQ has read each card: a cached row with its item, as the tick leaves it.
  for (const id of cached)
    store.upsertTrackerCard({
      connection: "f",
      linear_id: LinearId.parse(id),
      title: id,
      state_id: "s1",
      state_name: "Backlog",
      url: "",
      refreshed_at: 1,
      item: JSON.stringify({ id, project: null, milestone: null, labels: [] }),
    });
  let writes = 0;
  const counting = (inner: Tracker): Tracker =>
    new Proxy(inner, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (key === "setState") writes++;
          return value.apply(target, args);
        };
      },
    });
  const raw = trackerByKind(() => {
    throw new Error("no linear");
  }, clock);
  const factory: TrackerFactory = scopedFactory(
    (...args) => counting(raw(...args)),
    (kind, data) => {
      store.appendEvent(kind, data);
    },
  );
  const stateOf = (id: string): string =>
    JSON.parse(readFileSync(file, "utf8")).cards.find((c: { id: string }) => c.id === id).state;
  return {
    store,
    stateOf,
    writes: () => writes,
    run: () =>
      applyStageProjections({
        store,
        clock,
        logger: new MemoryLogger(clock),
        config,
        env: {},
        factory,
      }),
  };
}

test("HQ projects the stage of a card in owns and sends no request for one outside", async () => {
  const w = hq(["AGX-1", "SBY-2"]);
  // The stage of each card is stored as the stageCard call stores it.
  for (const card of ["AGX-1", "SBY-2"])
    w.store.setCardStage(card, "todo", "in_review", "review", { connection: "f" });
  await w.run();
  expect(w.stateOf("AGX-1")).toBe("In Review");
  expect(w.stateOf("SBY-2")).toBe("Backlog");
  expect(w.writes()).toBe(1);
  expect(w.store.cardTrackerRow("SBY-2")?.written_stage).toBe("backlog");
});

test("a card with a cached item in the scope of no project gets no request", async () => {
  const w = hq(["SBY-3"]);
  w.store.setCardStage("SBY-3", "todo", "in_review", "review", { connection: "f" });
  await w.run();
  expect(w.stateOf("SBY-3")).toBe("Backlog");
  expect(w.writes()).toBe(0);
});
