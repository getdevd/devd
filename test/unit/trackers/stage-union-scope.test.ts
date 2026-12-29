import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { trackerId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { buildConnection } from "../../../src/trackers/cards.ts";
import { trackerByKind } from "../../../src/trackers/file.ts";
import { scopedFactory } from "../../../src/trackers/scope.ts";
import { applyStageProjections } from "../../../src/trackers/stage.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const CARDS = ["AGX-1", "AGX-2", "SBY-3"];

/** A file tracker with each card in Backlog, and a store that holds each as an old Todo card. */
function world() {
  const clock = new FakeClock(1_800_000_000_000);
  const dir = tempDir("stage-union-");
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
      cards: CARDS.map((id) => ({ id, title: id, state: "Backlog" })),
    }),
  );
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const config: Config = {
    connections: {
      f: { kind: "file", file, states },
      unused: { kind: "file", file, states },
    },
    projects: { p: { repo: "x/p", connection: "f", owns: { teams: "AGX" } } },
  };
  store.useScope(config);
  const factory: TrackerFactory = scopedFactory(
    trackerByKind(() => {
      throw new Error("no linear");
    }, clock),
    (kind, data) => {
      store.appendEvent(kind, data);
    },
  );
  // One card under a bare id, one under a card key, one of another team, one on an unused connection.
  const seed = (card: string, connection: string) =>
    store.setCardStage(card, "todo", "todo", "test", { connection });
  seed("AGX-1", "f");
  seed("file-f_AGX-2", "f");
  seed("SBY-3", "f");
  const run = () =>
    applyStageProjections({
      store,
      clock,
      logger: new MemoryLogger(clock),
      config,
      env: {},
      factory,
    });
  const refused = () => store.eventsOfKind("tracker.write-refused").map((e) => e.data);
  return { store, run, refused, seed, file, config, factory };
}

describe("a stage move on a connection opened without a project", () => {
  test("moves a card of owns.teams under either id form and refuses the others", async () => {
    const w = world();
    await w.run();
    const written = (card: string) => w.store.cardTrackerRow(card)?.written_stage ?? null;
    expect(written("AGX-1")).toBe("todo");
    expect(written("file-f_AGX-2")).toBe("todo");
    expect(written("SBY-3")).toBeNull();
    expect(w.refused().map((r) => r.card)).toEqual(["SBY-3"]);
  });

  test("a connection that no project uses stays refused", async () => {
    const w = world();
    // The tracker holds AGX-1, so only a missing scope can stop the write.
    const connection = w.config.connections?.unused;
    if (connection === undefined) throw new Error("no connection");
    const open = buildConnection(w.config, { name: "unused", connection }, {}, w.factory);
    if (!open.ok) throw new Error(open.error.kind);
    const moved = await open.value.tracker.setState(trackerId("AGX-1"), "s2");
    expect(!moved.ok && moved.error.kind).toBe("out-of-scope");
    expect(w.refused()).toEqual([{ card: "AGX-1", action: "move" }]);
  });
});
