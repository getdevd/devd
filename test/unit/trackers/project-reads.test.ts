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
const UUID = "11111111-2222-3333-4444-555555555555";

function rig(answers: unknown[]) {
  const sent: { query: string; variables: Record<string, unknown> }[] = [];
  const send: Send = async (query, variables) => {
    sent.push({ query, variables });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const tracker = createLinearTracker(connection, send);
  expect(typeof tracker.projects).toBe("function");
  expect(typeof tracker.milestones).toBe("function");
  return { sent, tracker };
}

const projectPage = (names: string[], next: string | null) => ({
  projects: {
    nodes: names.map((n) => ({ id: `id-${n}`, name: n, url: `https://l/${n}` })),
    pageInfo: { hasNextPage: next !== null, endCursor: next },
  },
});
const milestonePage = (
  items: [string, number][],
  next: string | null,
  hasNext = next !== null,
) => ({
  project: {
    projectMilestones: {
      nodes: items.map(([n, o]) => ({ id: `m-${n}`, name: n, sortOrder: o })),
      pageInfo: { hasNextPage: hasNext, endCursor: next },
    },
  },
});

describe("projects()", () => {
  test("reads the workspace root connection through all pages", async () => {
    const { sent, tracker } = rig([projectPage(["A"], "c1"), projectPage(["B"], null)]);
    const res = await tracker.projects();
    expect(res.ok && res.value.map((p) => p.name)).toEqual(["A", "B"]);
    expect(sent[0]?.query).toContain("projects(first: 50, after: $after)");
    expect(sent[0]?.query).toContain("nodes { id name url }");
    expect(sent[0]?.query).not.toContain("team");
    expect(sent[0]?.variables).toEqual({ after: null });
    expect(sent[1]?.variables).toEqual({ after: "c1" });
  });

  test("a failed second page is an error", async () => {
    const { tracker } = rig([projectPage(["A"], "c1"), new Error("boom")]);
    const res = await tracker.projects();
    expect(res.ok).toBe(false);
  });

  test("a node with no id is bad-response", async () => {
    const { tracker } = rig([
      { projects: { nodes: [{ name: "A", url: "u" }], pageInfo: { hasNextPage: false } } },
    ]);
    const res = await tracker.projects();
    expect(!res.ok && res.error.kind).toBe("bad-response");
  });

  test("a missing cursor is bad-response with no further request", async () => {
    const stuck = projectPage(["A"], null);
    stuck.projects.pageInfo.hasNextPage = true;
    const { sent, tracker } = rig([stuck]);
    const res = await tracker.projects();
    expect(!res.ok && res.error.kind).toBe("bad-response");
    expect(sent).toHaveLength(1);
  });

  test("a repeated cursor is bad-response with no further request", async () => {
    const { sent, tracker } = rig([
      projectPage(["A"], "A"),
      projectPage(["B"], "B"),
      projectPage(["C"], "A"),
      projectPage(["D"], null),
    ]);
    const res = await tracker.projects();
    expect(!res.ok && res.error.kind).toBe("bad-response");
    expect(sent).toHaveLength(3);
  });
});

describe("milestones()", () => {
  test("reads project(id) through all pages, sorted by sortOrder", async () => {
    const { sent, tracker } = rig([
      milestonePage([["late", 5]], "c1"),
      milestonePage([["early", 1]], null),
    ]);
    const res = await tracker.milestones(UUID);
    expect(res.ok && res.value.map((m) => m.name)).toEqual(["early", "late"]);
    expect(sent[0]?.query).toContain("project(id: $id)");
    expect(sent[0]?.query).toContain("projectMilestones(first: 50, after: $after)");
    expect(sent[0]?.query).toContain("nodes { id name sortOrder }");
    expect(sent.map((s) => s.variables)).toEqual([
      { id: UUID, after: null },
      { id: UUID, after: "c1" },
    ]);
  });

  test("project: null is an error naming the id", async () => {
    const { tracker } = rig([{ project: null }]);
    const res = await tracker.milestones(UUID);
    expect(!res.ok && JSON.stringify(res.error)).toContain(UUID);
  });

  test("a failed second page is an error", async () => {
    const { tracker } = rig([milestonePage([["a", 1]], "c1"), new Error("boom")]);
    expect((await tracker.milestones(UUID)).ok).toBe(false);
  });

  test("a node with no id is bad-response", async () => {
    const bad = {
      project: {
        projectMilestones: {
          nodes: [{ name: "a", sortOrder: 1 }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    };
    const { tracker } = rig([bad]);
    const res = await tracker.milestones(UUID);
    expect(!res.ok && res.error.kind).toBe("bad-response");
  });

  test("a missing cursor is bad-response with no further request", async () => {
    const { sent, tracker } = rig([milestonePage([["a", 1]], null, true)]);
    const res = await tracker.milestones(UUID);
    expect(!res.ok && res.error.kind).toBe("bad-response");
    expect(sent).toHaveLength(1);
  });

  test("a repeated cursor is bad-response with no further request", async () => {
    const { sent, tracker } = rig([
      milestonePage([["a", 1]], "A"),
      milestonePage([["b", 2]], "B"),
      milestonePage([["c", 3]], "A"),
      milestonePage([["d", 4]], null),
    ]);
    const res = await tracker.milestones(UUID);
    expect(!res.ok && res.error.kind).toBe("bad-response");
    expect(sent).toHaveLength(3);
  });
});
