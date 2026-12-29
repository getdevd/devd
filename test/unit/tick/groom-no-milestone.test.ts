/** The groom reaches each Backlog card of an owned project: milestone cards first, then cards with none. */
import { describe, expect, test } from "bun:test";
import type { Owns } from "../../../src/core/scope.ts";
import { groomRig } from "../../helpers/groom-rig.ts";
import { strictScope } from "../../helpers/scope.ts";

const TEXT = "## What\n\nDo it.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Check it.\n";

async function world(opts: { reads?: number; owns?: Owns } = {}) {
  const w = await groomRig({
    noCard: ["p"],
    tick: { ready_floor: 50, ...(opts.reads === undefined ? {} : { groom_reads: opts.reads }) },
  });
  strictScope(w.store);
  const fake = w.fakes.get("p");
  const project = w.config.projects?.p;
  if (fake === undefined || project === undefined) throw new Error("rig");
  w.config.projects = { p: { ...project, owns: opts.owns ?? { projects: "P1" } } };
  fake.projectList = [
    { id: "P1", name: "pp", url: "" },
    { id: "Q1", name: "qq", url: "" },
  ];
  const put = (id: string, extra: Parameters<typeof fake.put>[4] = {}) =>
    fake.put(id, "Backlog", `card ${id}`, TEXT, {
      projectId: "P1",
      projectName: "pp",
      project: "pp",
      rank: 1,
      ...extra,
    });
  /** Passes until the groom of the pick has ended; returns the card that was picked. */
  const next = async (): Promise<string | undefined> => {
    const before = w.store.eventsOfKind("groom.step").filter((e) => e.data.step === "pick").length;
    for (let i = 0; i < 8; i++) {
      await w.pass();
      await w.units.settle();
      const picks = w.store.eventsOfKind("groom.step").filter((e) => e.data.step === "pick");
      if (picks.length > before) {
        for (let j = 0; j < 8; j++) {
          await w.pass();
          await w.units.settle();
        }
        return String(picks.at(-1)?.data.card);
      }
    }
    return undefined;
  };
  const allPicks = (): string[] =>
    w.store
      .eventsOfKind("groom.step")
      .filter((e) => e.data.step === "pick")
      .map((e) => String(e.data.card));
  /** One pass only: the cards it picked. */
  const once = async (): Promise<string[]> => {
    await w.pass();
    return allPicks();
  };
  return { w, fake, put, next, once, allPicks };
}

/** Open milestones of the fake come from its open cards, so a card with a milestone makes one. */
describe("a card with no milestone", () => {
  test("is picked when its project has no open milestone", async () => {
    const { w, fake, put, next } = await world();
    put("A-1");
    put("Z-1", { projectId: "Q1", projectName: "qq", project: "qq" });
    expect(await next()).toBe("A-1");
    const pick = w.store.eventsOfKind("groom.step").find((e) => e.data.step === "pick");
    expect(pick?.data.source).toBe("backlog");
    expect(await next()).toBeUndefined();
    expect(fake.cards.get("Z-1")?.state.name).toBe("Backlog");
    expect(w.calls.review).toEqual(["A-1"]);
    expect(fake.calls.filter((c) => c.op === "card").map((c) => c.id)).not.toContain("Z-1");
  });

  test("waits while an open milestone holds a card, then is picked", async () => {
    const { w, fake, put, next } = await world();
    put("A-1", { priority: 1 });
    put("B-1", { milestone: "M1", milestoneOrder: 1 });
    w.store.replacePins("p", ["A-1"]);
    expect(await next()).toBe("B-1");
    expect(await next()).toBeUndefined();
    expect(fake.cards.get("A-1")?.state.name).toBe("Backlog");
    // M1 has no open card left.
    fake.put("B-1", "Done", "card B-1", TEXT, {
      projectId: "P1",
      milestone: "M1",
      milestoneOrder: 1,
    });
    expect(await next()).toBe("A-1");
  });
});

describe("the walk order", () => {
  test("a card of the current milestone is picked on the first pass, before urgent cards use the read allowance", async () => {
    const { put, once } = await world({ reads: 12 });
    for (let i = 0; i < 13; i++) put(`N-${i + 1}`, { priority: 1 });
    for (let i = 0; i < 13; i++)
      put(`T-${i + 1}`, { priority: 1, milestone: "M2", milestoneOrder: 2 });
    put("B-1", { milestone: "M1", milestoneOrder: 1 });
    expect(await once()).toEqual(["B-1"]);
  });

  test("a milestone scope picks only cards of that milestone, in the existing order", async () => {
    const { w, put, next, allPicks } = await world({ owns: { milestones: "M1" } });
    const project = w.config.projects?.p;
    if (project === undefined) throw new Error("rig");
    w.config.projects = { p: { ...project, current_milestone: "M1" } };
    put("N-1", { priority: 1 });
    put("T-1", { priority: 1, milestone: "M2", milestoneOrder: 2 });
    // No rank key is set, so the order is the one the tracker lists, by id.
    for (const id of ["B-3", "B-1", "B-2"]) put(id, { milestone: "M1", milestoneOrder: 1 });
    for (let i = 0; i < 4; i++) await next();
    expect(allPicks()).toEqual(["B-1", "B-2", "B-3"]);
  });
});
