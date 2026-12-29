import { describe, expect, test } from "bun:test";
import type { FinishedCard, OpenCard } from "../../../src/cli/verify-queue.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { cardNextRig } from "../../helpers/card-next-rig.ts";

const f = (id: string, finished_at: number | null): FinishedCard => ({ id, finished_at });
const ids = (cards: readonly FinishedCard[]) => cards.map((c) => c.id);
/** Loads the module inside the test, so a base without it fails by assertion. */
const order = async (
  finished: readonly FinishedCard[],
  open: readonly OpenCard[],
  pins: readonly string[],
) => {
  const mod = await import("../../../src/cli/verify-queue.ts").catch(() => null);
  expect(mod?.orderVerifyQueue).toBeDefined();
  return ids(mod?.orderVerifyQueue(finished, open, pins) ?? []);
};

const release = (id: string, version: string, blockedBy: string[] = []): OpenCard[] => [
  { id, title: `Release ${version}`, blocks: [] },
  ...blockedBy.map((b) => ({ id: b, title: `card ${b}`, blocks: [id] })),
];

describe("orderVerifyQueue", () => {
  test("orders by tier, then oldest finish; no time sorts last; ties keep input order", async () => {
    const open: OpenCard[] = [
      ...release("R", "1.2.3", ["T1"]),
      { id: "T2", title: "t2", blocks: ["X"] },
    ];
    const finished = [f("N1", null), f("T3b", 5), f("T2", 9), f("T1", 20), f("T3a", 5), f("N0", 1)];
    expect(await order(finished, open, [])).toEqual(["T1", "T2", "N0", "T3b", "T3a", "N1"]);
  });

  test("tier 1 follows the highest release version and the verify reset card", async () => {
    const open: OpenCard[] = [
      ...release("R1", "1.9.0", ["A"]),
      ...release("R2", "1.10.0", ["B"]),
      { id: "V", title: "Verify reset on HQ is forwarded and refused", blocks: [] },
      { id: "C", title: "c", blocks: ["V"] },
      { id: "D", title: "d", blocks: ["Z"] },
    ];
    const finished = [f("D", 1), f("A", 2), f("C", 3), f("B", 4)];
    expect(await order(finished, open, [])).toEqual(["C", "B", "D", "A"]);
  });

  test("pins come first in pin order, ahead of tier 1", async () => {
    const open = release("R", "2.0.0", ["T1"]);
    const finished = [f("T1", 1), f("P2", 9), f("P1", 8)];
    expect(await order(finished, open, ["P1", "P2"])).toEqual(["P1", "P2", "T1"]);
  });
});

describe("devd verify queue", () => {
  test("a TL session selects its project without a flag", async () => {
    const t = cardNextRig();
    t.session("tl-p", "tl");
    t.session("e1", "engineer", "w_A-1");
    t.withStore((s) => s.recordSessionExit("e1", "done"));
    const result = await t.devd(["verify", "queue"], { DEVD_SESSION_ID: "tl-p" });
    expect(result.code).toBe(0);
    expect(result.out.trim()).toBe("w_A-1");
  });

  test("the next card is the tier 1 card, though it finished last", async () => {
    const t = cardNextRig();
    const at = { projectId: "proj-p", projectName: "proj-p" };
    t.fake.put("A-6", "Queued", "Release 1.0.0", "", at);
    t.fake.put("A-7", "Doing", "late but blocks the release", "", {
      ...at,
      blocks: [{ id: LinearId.parse("A-6"), open: true, started: false }],
    });
    // A base without the rig export fails here by assertion, not by a TypeError.
    expect(typeof t.withStore).toBe("function");
    t.session("e1", "engineer", "w_A-1");
    t.session("e4", "engineer", "w_A-4");
    t.session("e7", "engineer", "w_A-7");
    // A-1 finishes first and A-7, the tier 1 card, last: only the tier can put A-7 ahead.
    for (const id of ["e1", "e4", "e7"]) {
      t.withStore((s) => s.recordSessionExit(id, "done"));
      t.clock.advance(60_000);
    }
    const res = await t
      .devd(["verify", "queue", "--project", "p"], { DEVD_ROLE: "tl" })
      .catch((e) => ({ code: 1, out: "", err: String(e) }));
    expect(res.err).toBe("");
    expect(res.out.split("\n")[0]).toBe("w_A-7");
    expect(res.out.trim().split("\n")).toEqual(["w_A-7", "w_A-1", "w_A-4"]);
  });
});
