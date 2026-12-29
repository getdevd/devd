import { describe, expect, test } from "bun:test";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { createLinearTracker, type Send } from "../../../src/trackers/linear.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const PROJECT = "11111111-2222-3333-4444-555555555555";

function rig(answers: unknown[]) {
  const sent: { query: string; variables: Record<string, unknown> }[] = [];
  const send: Send = async (query, variables) => {
    sent.push({ query, variables });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const tracker = createLinearTracker(connection, send);
  expect(typeof tracker.cardsOfProject).toBe("function");
  return { sent, tracker };
}

const issue = (id: string, state: string) => ({
  identifier: id,
  title: `title ${id}`,
  url: `https://l/${id}`,
  sortOrder: 1,
  priority: 0,
  state: { id: `s-${state}`, name: state },
  projectMilestone: null,
  project: { id: PROJECT, name: "P" },
  inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
});
const page = (nodes: unknown[], next: string | null, hasNext = next !== null) => ({
  issues: { nodes, pageInfo: { hasNextPage: hasNext, endCursor: next } },
});

describe("cardsOfProject()", () => {
  test("filters by project only and reads every page", async () => {
    const { sent, tracker } = rig([
      page([issue("MOX-1", "Backlog")], "c1"),
      page([issue("OTH-2", "Pending Sign-off")], null),
    ]);
    const res = await tracker.cardsOfProject(PROJECT);
    expect(res.ok && res.value.map((c) => [c.id, c.state.name])).toEqual([
      ["MOX-1", "Backlog"],
      ["OTH-2", "Pending Sign-off"],
    ]);
    expect(sent).toHaveLength(2);
    for (const s of sent) {
      expect(s.query).toContain("filter: { project: { id: { eq: $project } } }");
      expect(s.query).not.toContain("team");
      expect(s.query).not.toContain("state:");
      expect(s.variables.project).toBe(PROJECT);
    }
    expect(sent[0]?.variables.after).toBeNull();
    expect(sent[1]?.variables.after).toBe("c1");
  });

  test("a failed second page fails the whole read", async () => {
    const { tracker } = rig([page([issue("MOX-1", "Todo")], "c1"), new Error("boom")]);
    const res = await tracker.cardsOfProject(PROJECT);
    expect(res.ok).toBe(false);
  });

  test("a next page with no end cursor is a bad response and sends nothing more", async () => {
    const { sent, tracker } = rig([page([issue("MOX-1", "Todo")], null, true)]);
    const res = await tracker.cardsOfProject(PROJECT);
    expect(res.ok === false && res.error.kind).toBe("bad-response");
    expect(sent).toHaveLength(1);
  });

  test("a repeated end cursor is a bad response and sends nothing more", async () => {
    const { sent, tracker } = rig([
      page([issue("MOX-1", "Todo")], "c1"),
      page([issue("MOX-2", "Todo")], "c1"),
      page([], null),
    ]);
    const res = await tracker.cardsOfProject(PROJECT);
    expect(res.ok === false && res.error.kind).toBe("bad-response");
    expect(sent).toHaveLength(2);
  });
});

describe("card()", () => {
  test("reads a card by id with no team filter", async () => {
    const { sent, tracker } = rig([
      {
        issue: {
          ...issue("OTH-2", "Pending Sign-off"),
          description: "d",
          comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        },
      },
    ]);
    const res = await tracker.card(LinearId.parse("OTH-2"));
    expect(res.ok && res.value.state.name).toBe("Pending Sign-off");
    expect(sent[0]?.query).toContain("issue(id: $id)");
    expect(sent[0]?.query).not.toContain("team");
    expect(sent[0]?.variables).toEqual({ id: "OTH-2" });
  });
});
