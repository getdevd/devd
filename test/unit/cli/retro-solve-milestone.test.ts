import { describe, expect, test } from "bun:test";
import { runPeriod } from "../../../src/cli/retro-solve.ts";
import { PERIOD, world } from "../../helpers/retro-solve-world.ts";

const PLAIN = { condition: "the gate reruns the suite", change: "run the affected tests only" };

type World = ReturnType<typeof world>;

/** The milestone of the one card the solver made. */
const madeMilestone = (w: World): string | null | undefined => {
  const made = w.writes().filter((c) => c.op === "createCard");
  expect(made).toHaveLength(1);
  const call = made[0];
  if (call?.op !== "createCard") throw new Error("no card was made");
  return call.milestone;
};

const file = async (w: World) => {
  w.finding("slow-gate", { idle_slot_hours: 6 });
  w.queue();
  w.answers.solve = () => PLAIN;
  return runPeriod(w.seams, PERIOD, w.claim());
};

const milestones = (w: World, ...names: string[]) =>
  w.tracker.projectMilestones.set(
    "p",
    names.map((name, i) => ({ id: `m${i}`, name, sortOrder: i })),
  );

describe("the milestone of a filed card", () => {
  test("the first name of the stored list", async () => {
    const w = world();
    milestones(w, "M2. Delivery", "M3. Growth");
    w.store.replaceMilestoneSet("p", ["M2. Delivery", "M3. Growth"]);
    expect((await file(w)).state).toBe("done");
    expect(madeMilestone(w)).toBe("M2. Delivery");
  });

  test("the one open milestone of the tracker when no list is stored", async () => {
    const w = world();
    milestones(w, "M5. Open");
    w.tracker.put("A-1", "Todo", "x", "", {
      milestone: "M5. Open",
      milestoneOrder: 0,
      project: "p",
      projectId: "p",
    });
    expect((await file(w)).state).toBe("done");
    expect(madeMilestone(w)).toBe("M5. Open");
  });

  test("none when the project has no milestone", async () => {
    const w = world();
    expect((await file(w)).state).toBe("done");
    expect(madeMilestone(w)).toBeNull();
  });

  test("a stored short name becomes the full tracker name", async () => {
    const w = world();
    milestones(w, "M2. Delivery");
    w.store.replaceMilestoneSet("p", ["M2"]);
    expect((await file(w)).state).toBe("done");
    expect(madeMilestone(w)).toBe("M2. Delivery");
  });
});

describe("a failed milestone lookup", () => {
  test("files no card, writes no start event, and the next run files one", async () => {
    const w = world();
    milestones(w, "M2. Delivery");
    w.store.replaceMilestoneSet("p", ["M2"]);
    w.tracker.failOps.add("milestones");
    const first = await file(w);
    expect(first.state).toBe("blocked");
    expect(first.state === "blocked" && first.why).toBeTruthy();
    expect(w.writes()).toHaveLength(0);
    expect(w.store.eventsOfKind("retro.solve-create-start")).toHaveLength(0);
    w.tracker.failOps.delete("milestones");
    const again = await runPeriod(w.seams, PERIOD, w.claim());
    expect(again.state).toBe("done");
    expect(madeMilestone(w)).toBe("M2. Delivery");
  });
});
