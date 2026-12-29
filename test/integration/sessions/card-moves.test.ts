import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { budget } from "../../helpers/budget.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";

// Each git child has a 60 s deadline (killed and reaped when it passes). The worst test
// runs 2 spawns of up to 12 git children each, plus 10 more for commits and keys.
setDefaultTimeout(budget({ git: 34 }));

const GREET = "export const greet = (name: string) => 'hello, ' + name;\n";

describe("card moves in code", () => {
  test("a spawn moves the card to in_progress once; the first review moves it to in_review, a later one does not", async () => {
    const t = await engineerRepo();
    const moves = () => t.tracker.calls.filter((c) => c.op === "setState");

    await t.spawn("A-1");
    expect(moves()).toEqual([{ op: "setState", id: "A-1", stateId: "s-progress" }]);
    expect(t.tracker.cards.get("A-1")?.state.name).toBe("In Progress");

    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    await t.verify("A-1");
    const first = await t.cli(["review", "--card", "A-1", "--project", "p1"], t.worktree("A-1"));
    expect(first).toMatchObject({ code: 0, err: "" });
    expect(moves().map((c) => c.stateId)).toEqual(["s-progress", "s-review"]);
    expect(t.tracker.cards.get("A-1")?.state.name).toBe("In Review");

    await t.commit("A-1", "src/greet.ts", `${GREET}// v2\n`, "Greet again");
    await t.verify("A-1");
    const second = await t.cli(["review", "--card", "A-1", "--project", "p1"], t.worktree("A-1"));
    expect(second).toMatchObject({ code: 0, err: "" });
    expect(moves().map((c) => c.stateId)).toEqual(["s-progress", "s-review"]);
    expect(
      t
        .db((s) => s.cardEvents("A-1"))
        .filter((e) => e.kind === "card.moved")
        .map((e) => e.data),
    ).toEqual([
      { card: "A-1", state: "in_progress", connection: "one", from: "todo", cause: "spawn" },
      { card: "A-1", state: "in_review", connection: "one", from: "in_progress", cause: "review" },
    ]);
  });

  test("a tracker error in either move is logged and leaves the command's result unchanged", async () => {
    const t = await engineerRepo();
    t.tracker.failOps.add("setState");

    const spawned = await t.spawn("A-1");
    expect(spawned.code).toBe(0);
    expect(spawned.out).toBe("hq/eng:A-1\n");
    expect(spawned.err).toContain("warning");
    expect(spawned.err).not.toContain("sentinel-value-one");
    expect(t.db((s) => s.runningSessions()).map((r) => r.name)).toEqual(["eng:A-1"]);
    expect(t.tracker.cards.get("A-1")?.state.name).toBe("Todo");

    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    await t.verify("A-1");
    const reviewed = await t.cli(["review", "--card", "A-1", "--project", "p1"], t.worktree("A-1"));
    expect(reviewed.code).toBe(0);
    expect(reviewed.out).toBe("PASS (round 1 of 9)\n");
    expect(reviewed.err).toContain("warning");
    expect(t.tracker.cards.get("A-1")?.state.name).toBe("Todo");
    // The card's own stage moved though the send failed; the tracker was not told.
    expect(t.db((s) => s.cardStage("A-1"))).toBe("in_review");
    expect(t.db((s) => s.cardTrackerRow("A-1")?.written_stage ?? null)).toBeNull();

    const log = readFileSync(join(t.repo.home, ".devd", "devd.log"), "utf8");
    expect(log).toContain("could not move A-1 to in_progress");
    expect(log).toContain("could not move A-1 to in_review");
    expect(log).not.toContain("sentinel-value-one");
  });
});
