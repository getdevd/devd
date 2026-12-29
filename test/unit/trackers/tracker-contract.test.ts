import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import type { Tracker, TrackerState } from "../../../src/trackers/tracker.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES: TrackerState[] = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-ready", name: "Ready", type: "unstarted" },
  { id: "s-done", name: "Done", type: "completed" },
];
const id = (text: string) => LinearId.parse(text);

async function file(): Promise<Tracker> {
  const mod = await import("../../../src/trackers/file.ts").catch(() => null);
  expect(mod?.FileTracker).toBeDefined();
  const path = join(tempDir("file-tracker-"), "tracker.json");
  writeFileSync(
    path,
    JSON.stringify({
      states: STATES,
      projects: [{ id: "pid", name: "p" }],
      milestones: { pid: [{ id: "m1", name: "M1", sortOrder: 1 }] },
      cards: [
        { id: "T-1", title: "one", state: "Backlog", project: "p", description: "first" },
        { id: "T-2", title: "two", state: "Ready", project: "p" },
      ],
    }),
  );
  if (mod === null) throw new Error("the file tracker is missing");
  return new mod.FileTracker(path, new FakeClock());
}

async function fake(): Promise<Tracker> {
  const tracker = new FakeTracker(STATES);
  const extra = { projectId: "pid", projectName: "p", project: "p" };
  tracker.put("T-1", "Backlog", "one", "first", extra);
  tracker.put("T-2", "Ready", "two", "", extra);
  tracker.projectList = [{ id: "pid", name: "p", url: "https://example.test/p" }];
  tracker.projectMilestones.set("pid", [{ id: "m1", name: "M1", sortOrder: 1 }]);
  return tracker;
}

const trackers: [string, () => Promise<Tracker>][] = [
  ["file tracker", file],
  ["test tracker", fake],
];

for (const [kind, open] of trackers) {
  describe(`tracker contract: ${kind}`, () => {
    test("reads states, projects and milestones", async () => {
      const tracker = await open();
      const states = await tracker.states();
      expect(states.ok && states.value.map((s) => s.name)).toEqual(["Backlog", "Ready", "Done"]);
      const projects = await tracker.projects();
      expect(projects.ok && projects.value.map((p) => [p.id, p.name])).toEqual([["pid", "p"]]);
      const milestones = await tracker.milestones("pid");
      expect(milestones.ok && milestones.value.map((m) => m.name)).toEqual(["M1"]);
    });

    test("reads a card and the cards in states", async () => {
      const tracker = await open();
      const card = await tracker.card(id("T-1"));
      expect(card.ok && [card.value.title, card.value.description, card.value.state.name]).toEqual([
        "one",
        "first",
        "Backlog",
      ]);
      const missing = await tracker.card(id("T-9"));
      expect(!missing.ok && missing.error.kind).toBe("not-found");
      const ready = await tracker.cardsInStates(["s-ready"]);
      expect(ready.ok && ready.value.map((c) => c.id)).toEqual([id("T-2")]);
    });

    test("moves a card and adds a comment", async () => {
      const tracker = await open();
      const moved = await tracker.setState(id("T-1"), "s-ready");
      expect(moved.ok && moved.value.state.name).toBe("Ready");
      expect((await tracker.comment(id("T-1"), "hello")).ok).toBe(true);
      const card = await tracker.card(id("T-1"));
      expect(card.ok && [card.value.state.name, card.value.comments]).toEqual(["Ready", ["hello"]]);
      expect((await tracker.comment(id("T-9"), "x")).ok).toBe(false);
    });

    test("creates a card in the backlog of the project", async () => {
      const tracker = await open();
      const made = await tracker.createCard({
        title: "new",
        description: "body",
        project: "p",
        milestone: "M1",
      });
      expect(made.ok && [made.value.title, made.value.state.name, made.value.milestone]).toEqual([
        "new",
        "Backlog",
        "M1",
      ]);
      if (!made.ok) return;
      const read = await tracker.card(made.value.id);
      expect(read.ok && read.value.description).toBe("body");
    });
  });
}
