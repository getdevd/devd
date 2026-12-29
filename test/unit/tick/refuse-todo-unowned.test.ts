import { describe, expect, test } from "bun:test";

const NO_CRITERIA = "## Goal\n\nMake it work.\n";
const GOOD = "## Goal\n\nx\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";
const FACT = "card is not startable work";

/** The rig loads at run time, so this file loads on a base commit that has no rig. */
async function rig() {
  const loaded = await import("../../helpers/refuse-todo-rig.ts").catch(() => null);
  expect(loaded).not.toBeNull();
  if (loaded === null) throw new Error("the rig is missing");
  return loaded.refuseRig();
}
type Rig = Awaited<ReturnType<typeof rig>>;

// The rig project owns the team A. A card of the team MOX is outside it.
const open = (r: Rig, id: string, cause: string) =>
  r.store.openBlocker({
    card: r.key(id),
    project: "p",
    cause,
    detail: "older detail",
    remedy_kind: "config",
    remedy: "change the config",
    recheck: JSON.stringify({ kind: "holder-answer" }),
    stage: "todo",
    fixture: false,
    kind: "card",
    holder: "tl:p",
  }).blocker;

const state = (r: Rig, id: string) => r.blockers(id).map((b) => [b.cause, b.state, b.closing_fact]);

describe("refuse todo closes the refusals of cards outside the owned teams", () => {
  test("a refusal of a MOX card closes; another cause stays; the owned card is handled as before", async () => {
    const r = await rig();
    r.scoped({ teams: ["A"] });
    r.put("MOX-1", GOOD, false);
    r.put("MOX-2", NO_CRITERIA, true);
    r.put("MOX-3", GOOD, true);
    r.put("A-1", NO_CRITERIA, false);
    open(r, "MOX-1", "admit.no-spec-pass");
    open(r, "MOX-2", "admit.card-gap");
    open(r, "MOX-3", "criteria cannot be judged");
    const owned = open(r, "A-1", "admit.no-spec-pass");
    await r.pass();
    expect(state(r, "MOX-1")).toEqual([["admit.no-spec-pass", "closed", FACT]]);
    expect(state(r, "MOX-2")).toEqual([["admit.card-gap", "closed", FACT]]);
    expect(r.blockers("MOX-3").map((b) => [b.cause, b.state])).toEqual([
      ["criteria cannot be judged", "open"],
    ]);
    expect(r.store.cardStage(r.key("A-1"))).toBe("backlog");
    expect(r.store.getBlocker(owned.id)?.closing_fact).toBe(FACT);
    expect(r.comments()).toHaveLength(1);
    const writes = r.fake.calls.filter((c) => c.op === "comment" || c.op === "setState");
    expect(writes.map((c) => ("id" in c ? c.id : ""))).toEqual(["A-1", "A-1"]);
  });
});
