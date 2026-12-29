import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { trackerId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { buildConnection } from "../../../src/trackers/cards.ts";
import { trackerByKind } from "../../../src/trackers/file.ts";
import { scopedFactory } from "../../../src/trackers/scope.ts";
import { connectionWithoutProject } from "../../../src/trackers/stage.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

describe("a connection opened without a project", () => {
  test("keeps the refusal when no project uses it, and gets the owns of the projects that do", async () => {
    const clock = new FakeClock(1_800_000_000_000);
    const dir = tempDir("stage-unused-");
    const file = join(dir, "tracker.json");
    writeFileSync(
      file,
      JSON.stringify({
        id_prefix: "AGX",
        states: [
          { id: "s1", name: "Backlog", type: "backlog" },
          { id: "s2", name: "Todo", type: "unstarted" },
        ],
        cards: [{ id: "AGX-1", title: "t", state: "Backlog" }],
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
      projects: {
        p: { repo: "x/p", connection: "f", owns: { teams: "AGX" } },
        q: { repo: "x/q", connection: "f", owns: { teams: ["SBY", "AGX"], label: "x" } },
      },
    };
    const factory = scopedFactory(
      trackerByKind(() => {
        throw new Error("no linear");
      }, clock),
      (kind, data) => {
        store.appendEvent(kind, data);
      },
    );
    // The tracker holds the card, so only a missing scope can stop the write.
    const unused = connectionWithoutProject(config, "unused");
    expect(unused?.owns).toBeUndefined();
    if (unused === null) throw new Error("the connection is missing");
    const open = buildConnection(config, unused, {}, factory);
    if (!open.ok) throw new Error(open.error.kind);
    const moved = await open.value.tracker.setState(trackerId("AGX-1"), "s2");
    expect(!moved.ok && moved.error.kind).toBe("out-of-scope");
    expect(store.eventsOfKind("tracker.write-refused").map((e) => e.data)).toEqual([
      { card: "AGX-1", action: "move" },
    ]);
    // The connection that projects use carries the union of their owns, without a repeat.
    expect(connectionWithoutProject(config, "f")?.owns).toEqual({
      teams: ["AGX", "SBY"],
      label: ["x"],
    });
  });
});
