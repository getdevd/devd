import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { tempDir } from "../../helpers/tmp.ts";

const id = (text: string) => LinearId.parse(text);
const STATES = {
  ready: "Ready",
  in_progress: "Doing",
  in_review: "Review",
  done: "Done",
};

async function opener() {
  const mod = await import("../../../src/trackers/file.ts").catch(() => null);
  expect(mod?.FileTracker).toBeDefined();
  if (mod === null) throw new Error("the file tracker is missing");
  return (path: string) => new mod.FileTracker(path, new FakeClock());
}

function dir(): string {
  return tempDir("file-tracker-");
}

function configWith(connection: unknown): string {
  const path = join(dir(), "config.json");
  writeFileSync(path, JSON.stringify({ connections: { f: connection } }));
  return path;
}

describe("file connection in the config", () => {
  test("loads with an existing file, refuses a missing file and an unknown kind", () => {
    const real = join(dir(), "tracker.json");
    writeFileSync(real, "{}");
    expect(loadConfig(configWith({ kind: "file", file: real, states: STATES })).ok).toBe(true);

    const gone = join(dir(), "absent.json");
    const missing = loadConfig(configWith({ kind: "file", file: gone, states: STATES }));
    expect(!missing.ok && JSON.stringify(missing.error)).toContain(gone);

    const unknown = loadConfig(configWith({ kind: "jira", file: real, states: STATES }));
    expect(!unknown.ok && JSON.stringify(unknown.error)).toContain("linear, file");
  });
});

describe("file tracker writes", () => {
  test("a new tracker on the same file reads each change", async () => {
    const path = join(dir(), "tracker.json");
    writeFileSync(
      path,
      JSON.stringify({
        states: [
          { id: "b", name: "Backlog", type: "backlog" },
          { id: "r", name: "Ready", type: "unstarted" },
        ],
        projects: [{ id: "pid", name: "p" }],
        milestones: { pid: [{ id: "m1", name: "M1", sortOrder: 1 }] },
        cards: [{ id: "T-1", title: "one", state: "Backlog", project: "p", milestone: "M1" }],
      }),
    );
    const open = await opener();
    const first = open(path);
    expect((await first.setState(id("T-1"), "r")).ok).toBe(true);
    expect((await first.comment(id("T-1"), "a note")).ok).toBe(true);
    const made = await first.createCard({ title: "two", description: "d", project: "p" });
    expect((await first.updateMilestone("m1", { name: "Renamed" })).ok).toBe(true);

    const second = open(path);
    const card = await second.card(id("T-1"));
    expect(card.ok && [card.value.state.name, card.value.comments, card.value.milestone]).toEqual([
      "Ready",
      ["a note"],
      "Renamed",
    ]);
    expect(made.ok && made.value.id).toBe(id("T-2"));
    const created = await second.card(id("T-2"));
    expect(created.ok && created.value.title).toBe("two");
    const milestones = await second.milestones("pid");
    expect(milestones.ok && milestones.value.map((m) => m.name)).toEqual(["Renamed"]);
    expect(JSON.parse(readFileSync(path, "utf8")).cards[0].state).toBe("Ready");
  });

  test("an edit of the file by hand shows in the next call", async () => {
    const path = join(dir(), "tracker.json");
    const body = (state: string) =>
      JSON.stringify({
        states: [
          { id: "b", name: "Backlog", type: "backlog" },
          { id: "r", name: "Ready", type: "unstarted" },
        ],
        cards: [{ id: "T-1", title: "one", state }],
      });
    writeFileSync(path, body("Backlog"));
    const open = await opener();
    const tracker = open(path);
    expect((await tracker.cardsInStates(["r"])).ok).toBe(true);
    writeFileSync(path, body("Ready"));
    const ready = await tracker.cardsInStates(["r"]);
    expect(ready.ok && ready.value.map((c) => c.id)).toEqual([id("T-1")]);
  });
});
