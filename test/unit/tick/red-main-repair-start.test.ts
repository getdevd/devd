import { describe, expect, test } from "bun:test";
import { openIncident } from "../../../src/tick/base-red.ts";
import { groomPass } from "../../../src/tick/groom.ts";
import { redMainRepair } from "../../../src/tick/red-main-repair.ts";
import { keyIn, openConnection } from "../../../src/trackers/cards.ts";
import { groomRig } from "../../helpers/groom-rig.ts";

const REPO = "git@example.com:org/app.git";
const SHA = "a".repeat(40);
const TEST = "test/unit/one.test.ts";

async function filed() {
  const rig = await groomRig({ noCard: ["p"], tick: { ready_floor: 1 } });
  const fake = rig.fakes.get("p");
  if (fake === undefined) throw new Error("no tracker");
  fake.projectList = [{ id: "P-p", name: "p", url: "" }];
  fake.projectMilestones.set("P-p", [{ id: "m1", name: "M1", sortOrder: 1 }]);
  rig.config.projects = { p: { repo: "/r", connection: "c-p", current_milestone: "M1" } };
  const repos = async () => [{ project: "p", repo: REPO, name: "app", test: ["bun", "test"] }];
  const red = (check: string) => openIncident(rig.store, REPO, SHA, check, "", "");
  red(TEST);
  await redMainRepair(rig.ctx, { repos });
  const created = fake.calls.filter((c) => c.op === "createCard");
  const id = created.length === 1 ? (fake.cards.keys().next().value ?? "") : "";
  const opened = openConnection(rig.config, "p", rig.ctx.env, rig.ctx.tracker);
  if (!opened.ok) throw new Error("no connection");
  const key = keyIn(opened.value, id);
  return { rig, fake, repos, red, id, key, created };
}

describe("the start of a repair card", () => {
  test("a filed card has a spec PASS, moves to Todo and starts no review", async () => {
    const { rig, fake, id, key } = await filed();
    expect(id).not.toBe("");
    expect(rig.store.specPassed(key)).toBe(true);
    await groomPass(rig.ctx, "p");
    expect(rig.calls.review).toEqual([]);
    expect(fake.cards.get(id)?.state.name).toBe("Todo");
  });

  test("an edit of the text leaves a revision with no PASS", async () => {
    const { rig, id, key } = await filed();
    expect(rig.store.specPassed(key)).toBe(true);
    const row = rig.store.latestCardText(key);
    if (row === null) throw new Error("no text");
    rig.store.saveCardText({ ...row, description: `${row.description}\nMore.`, saved_at: 1 });
    expect(rig.store.specPassed(key)).toBe(false);
    expect(id).not.toBe("");
  });

  test("a check that turns red later adds a comment and keeps the PASS", async () => {
    const { rig, fake, repos, red, key } = await filed();
    red("test/unit/two.test.ts");
    await redMainRepair(rig.ctx, { repos });
    expect(fake.calls.filter((c) => c.op === "comment")).toHaveLength(1);
    expect(fake.calls.filter((c) => c.op === "createCard")).toHaveLength(1);
    expect(rig.store.specPassed(key)).toBe(true);
  });
});
