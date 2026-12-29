import { describe, expect, test } from "bun:test";
import { refuseRig } from "../../helpers/refuse-todo-rig.ts";

const NO_CRITERIA = "## Goal\n\nMake it work.\n";
const FACT = "card is not startable work";

const open = (r: Awaited<ReturnType<typeof refuseRig>>, id: string, cause: string) =>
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

describe("refuse todo closes by the scope the project owns, not the teams it reads", () => {
  test("a project that reads MOX and AGX and owns AGX closes the MOX refusal only", async () => {
    const r = await refuseRig();
    const project = r.config.projects?.p;
    if (project === undefined) throw new Error("no project p");
    project.teams = ["MOX", "AGX"];
    r.scoped({ teams: ["AGX"] });
    r.put("MOX-1", NO_CRITERIA, false);
    r.put("MOX-2", NO_CRITERIA, false);
    r.put("AGX-1", NO_CRITERIA, false);
    open(r, "MOX-1", "admit.no-spec-pass");
    open(r, "MOX-2", "criteria cannot be judged");
    await r.pass();
    expect(r.blockers("MOX-1").map((b) => [b.state, b.closing_fact])).toEqual([["closed", FACT]]);
    expect(r.blockers("MOX-2").map((b) => [b.cause, b.state])).toEqual([
      ["criteria cannot be judged", "open"],
    ]);
    expect(r.store.cardStage(r.key("AGX-1"))).toBe("backlog");
    const writes = r.fake.calls.filter((c) => c.op === "comment" || c.op === "setState");
    expect(writes.map((c) => ("id" in c ? c.id : ""))).toEqual(["AGX-1", "AGX-1"]);
    expect(r.comments()).toHaveLength(1);
  });
});
