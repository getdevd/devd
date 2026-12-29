import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { readGroom, sha256 } from "../../../src/tick/groom-state.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { groomRig } from "../../helpers/groom-rig.ts";
import { quiet } from "../../helpers/groom-units.ts";

const TEXT = "## What\n\nDo it.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Check it.\n";
const FIXED = `${TEXT}C2 | kind: unit | assert: Check it twice.\n`;
type Rig = Awaited<ReturnType<typeof groomRig>>;

/** Puts card `id` in `state` with no review row: the fixture adds a PASS only for a Todo `put`. */
async function plant(
  rig: Rig,
  id: string,
  state: "Backlog" | "Todo",
  rank = 1,
  blockedByCards: string[] = [],
) {
  const fake = rig.fakes.get("p");
  fake?.put(id, "Backlog", `card ${id}`, TEXT, {
    projectId: "P-p",
    milestone: "M1",
    milestoneOrder: 1,
    rank,
    blockedByCards,
  });
  if (state === "Todo") await fake?.setState(LinearId.parse(id), "s-todo");
}

const groom = (rig: Rig) => quiet(rig.ctx, () => groomOnly(rig), "p");
async function groomOnly(rig: Rig): Promise<void> {
  const { groomPass } = await import("../../../src/tick/groom.ts");
  await groomPass(rig.ctx, "p");
}
const picks = (rig: Rig) =>
  rig.store.eventsOfKind("groom.step").filter((e) => e.data.step === "pick");
const stateOf = (rig: Rig, id: string) => rig.fakes.get("p")?.cards.get(id)?.state.name;

describe("the groom reviews a Todo card that has no review", () => {
  for (const floor of [0, 1]) {
    test(`it is picked with source todo at floor ${floor}`, async () => {
      const rig = await groomRig({ tick: { ready_floor: floor }, noCard: ["p"] });
      await plant(rig, "P-2", "Todo");
      await groom(rig);
      expect(picks(rig).map((e) => [e.data.card, e.data.source])).toEqual([["P-2", "todo"]]);
      expect(rig.calls.review).toEqual(["P-2"]);
      expect(stateOf(rig, "P-2")).toBe("Todo");
      expect(rig.store.specPassed("P-2")).toBe(true);
    });
  }

  test("a FAIL starts a writer round, and the corrected card returns to Todo", async () => {
    let n = 0;
    const rig = await groomRig({
      tick: { ready_floor: 0 },
      noCard: ["p"],
      seams: {
        review: async () => {
          n++;
          const text = n === 1 ? TEXT : FIXED;
          return n === 1
            ? { kind: "FAIL", round: 1, findings: "- [a] add C2", sha: sha256(text) }
            : { kind: "PASS", round: 2, findings: "VERDICT: PASS", sha: sha256(text) };
        },
        write: async (input) => ({ ok: true, title: input.title, text: FIXED }),
      },
    });
    await plant(rig, "P-2", "Todo");
    for (let i = 0; i < 6; i++) await groom(rig);
    expect(picks(rig).map((e) => e.data.source)).toEqual(["todo"]);
    expect(rig.steps()).toContain("write");
    expect(rig.fakes.get("p")?.descriptions.get("P-2")).toBe(FIXED);
    expect(stateOf(rig, "P-2")).toBe("Todo");
    expect(readGroom(rig.store, "p")?.origin).toBe("todo");
  });

  test("a card with a passed review, a parked card and a blocked card get no unit", async () => {
    const rig = await groomRig({ tick: { ready_floor: 0 }, noCard: ["p"] });
    const fake = rig.fakes.get("p");
    fake?.put("P-2", "Todo", "card P-2", TEXT, {
      projectId: "P-p",
      milestone: "M1",
      milestoneOrder: 1,
      rank: 1,
    });
    await plant(rig, "P-3", "Todo", 2);
    recordPark(rig.store, {
      card: "P-3",
      project: "p",
      reason: "hold",
      by: "operator",
      until: null,
      role: "owner",
    });
    await plant(rig, "P-5", "Todo", 4, ["P-9"]);
    fake?.put("P-9", "Backlog", "card P-9", TEXT, {
      projectId: "P-p",
      milestone: "M1",
      milestoneOrder: 1,
      rank: 9,
    });
    await groom(rig);
    expect(picks(rig)).toEqual([]);
    expect(rig.calls.review).toEqual([]);
  });

  test("an unreviewed Todo card is picked before a Backlog card", async () => {
    const rig = await groomRig({ tick: { ready_floor: 5 }, noCard: ["p"] });
    await plant(rig, "P-2", "Backlog", 1);
    await plant(rig, "P-3", "Todo", 2);
    await groom(rig);
    expect(picks(rig).map((e) => [e.data.card, e.data.source])).toEqual([["P-3", "todo"]]);
  });
});
