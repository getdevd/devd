import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Owns } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { createCard } from "../../../src/trackers/cards.ts";
import { refusalLogOf, scopeTracker } from "../../../src/trackers/scope.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { strictScope } from "../../helpers/scope.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-back", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
];

class StrictFake extends FakeTracker {
  constructor() {
    super(STATES);
    this.strict = true;
  }
}

function world(owns: Owns, projects?: { id: string; name: string }[]) {
  const fake = new StrictFake();
  fake.projectList = (
    projects ?? [
      { id: "p1", name: "P1" },
      { id: "p2", name: "P2" },
    ]
  ).map((p) => ({ ...p, url: "u" }));
  for (const p of fake.projectList) {
    fake.projectMilestones.set(p.id, [{ id: `m-${p.id}`, name: "Sprint 1", sortOrder: 1 }]);
  }
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.useScope({ projects: { p: { connection: "c", owns } } });
  strictScope(store);
  const tracker = scopeTracker(fake, { owns, log: refusalLogOf(store), team: () => "AGX" });
  const open = {
    name: "c",
    connection: {
      kind: "linear",
      workspace: "w",
      team: "AGX",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "P", in_review: "R", done: "Done" },
    },
    owns,
    tracker: fake,
    redact: (t: string) => t,
  } satisfies Parameters<typeof createCard>[1];
  const viaCards = (project: string, milestone: string | null = null) =>
    createCard({ store, clock }, open, { title: "t", description: "d", project, milestone });
  const viaTracker = (project: string, milestone: string | null = null) =>
    tracker.createCard({ title: "t", description: "d", project, milestone, team: "AGX" });
  const created = () => fake.calls.filter((c) => c.op === "createCard").length;
  const reads = () => fake.calls.filter((c) => c.op === "projects" || c.op === "milestones").length;
  const refused = () => store.eventsOfKind("tracker.write-refused").map((e) => e.data);
  return { fake, viaCards, viaTracker, created, reads, refused };
}

describe("creation against an owns of ids", () => {
  test("C1 a milestone id allows its own project's milestone only, through cards", async () => {
    const w = world({ milestones: ["m-p1"] });
    expect((await w.viaCards("P1", "Sprint 1")).ok).toBe(true);
    expect(w.created()).toBe(1);
    expect((await w.viaCards("P2", "Sprint 1")).ok).toBe(false);
    expect(w.created()).toBe(1);
  });

  test("C2 the same through the scope wrapper, with one refused event", async () => {
    const w = world({ milestones: ["m-p1"] });
    expect((await w.viaTracker("P1", "Sprint 1")).ok).toBe(true);
    expect(w.created()).toBe(1);
    expect((await w.viaTracker("P2", "Sprint 1")).ok).toBe(false);
    expect(w.created()).toBe(1);
    expect(w.refused()).toEqual([{ card: "AGX-new", action: "create" }]);
  });

  test("C3 a project id allows that project with no milestone", async () => {
    const w = world({ projects: ["p1"] });
    expect((await w.viaCards("P1")).ok).toBe(true);
    expect(w.created()).toBe(1);
    expect((await w.viaCards("P2")).ok).toBe(false);
    expect(w.created()).toBe(1);
  });

  test("C4 same-named projects need every one in scope", async () => {
    const two = [
      { id: "c1", name: "Core" },
      { id: "c2", name: "Core" },
    ];
    const both = world({ projects: ["c1", "c2"] }, two);
    expect((await both.viaCards("Core")).ok).toBe(true);
    expect(both.created()).toBe(1);
    const one = world({ projects: ["c1"] }, two);
    expect((await one.viaCards("Core")).ok).toBe(false);
    expect(one.created()).toBe(0);
  });

  test("C4 a project whose id equals the name is held by the owner check", async () => {
    const w = world({ projects: ["p2"] }, [
      { id: "App", name: "Legacy" },
      { id: "p2", name: "App" },
    ]);
    expect((await w.viaCards("App")).ok).toBe(false);
    expect(w.created()).toBe(0);
  });

  test("C4 an unknown project name is refused with no create", async () => {
    const w = world({ projects: ["p1"] });
    expect((await w.viaCards("Nope")).ok).toBe(false);
    expect((await w.viaCards("P1", "No such")).ok).toBe(false);
    expect(w.created()).toBe(0);
  });

  test("C5 an owns of names allows as before and reads nothing", async () => {
    const w = world({ milestones: ["Sprint 1"] });
    expect((await w.viaCards("P1", "Sprint 1")).ok).toBe(true);
    expect((await w.viaCards("P2", "Sprint 1")).ok).toBe(true);
    const t = world({ teams: ["AGX"] });
    expect((await t.viaCards("P1")).ok).toBe(true);
    expect(w.reads() + t.reads()).toBe(0);
  });
});
