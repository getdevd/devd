import { describe, expect, test } from "bun:test";
import type { Connection } from "../../../src/core/config.ts";
import { createLinearTracker, type Send } from "../../../src/trackers/linear.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

function rig(answer: unknown) {
  const sent: { query: string; variables: Record<string, unknown> }[] = [];
  const send: Send = async (query, variables) => {
    sent.push({ query, variables });
    return answer;
  };
  const tracker = createLinearTracker(connection, send);
  expect(typeof tracker.createMilestone).toBe("function");
  expect(typeof tracker.updateMilestone).toBe("function");
  return { sent, tracker };
}
const written = (key: string, ok: boolean, m: unknown) => ({
  [key]: { success: ok, projectMilestone: m },
});
const m = { id: "m1", name: "N", sortOrder: 2 };

describe("milestone writes", () => {
  test("createMilestone sends the project, name and order", async () => {
    const { sent, tracker } = rig(written("projectMilestoneCreate", true, m));
    const res = await tracker.createMilestone("p1", "N", 2);
    expect(res).toEqual({ ok: true, value: m });
    expect(sent[0]?.query).toContain("projectMilestoneCreate");
    expect(sent[0]?.variables).toEqual({ input: { projectId: "p1", name: "N", sortOrder: 2 } });
  });

  test("updateMilestone sends only the fields given", async () => {
    const a = rig(written("projectMilestoneUpdate", true, m));
    expect(await a.tracker.updateMilestone("m1", { name: "N" })).toEqual({ ok: true, value: m });
    expect(a.sent[0]?.query).toContain("projectMilestoneUpdate(id: $id, input: $input)");
    expect(a.sent[0]?.query).toContain("$id: String!");
    expect(a.sent[0]?.query).toContain("projectMilestone { id name sortOrder }");
    expect(a.sent[0]?.variables).toEqual({ id: "m1", input: { name: "N" } });
    const b = rig(written("projectMilestoneUpdate", true, m));
    expect(await b.tracker.updateMilestone("m1", { sortOrder: 0 })).toEqual({ ok: true, value: m });
    expect(b.sent[0]?.variables).toEqual({ id: "m1", input: { sortOrder: 0 } });
  });

  test("success false or a null milestone is request-failed", async () => {
    for (const answer of [
      written("projectMilestoneCreate", false, m),
      written("projectMilestoneCreate", true, null),
    ]) {
      const res = await rig(answer).tracker.createMilestone("p1", "N", 2);
      expect(!res.ok && res.error.kind).toBe("request-failed");
    }
    for (const answer of [
      written("projectMilestoneUpdate", false, m),
      written("projectMilestoneUpdate", true, null),
    ]) {
      const res = await rig(answer).tracker.updateMilestone("m1", { name: "N" });
      expect(!res.ok && res.error.kind).toBe("request-failed");
    }
  });
});
