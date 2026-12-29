import { describe, expect, test } from "bun:test";
import type { Connection } from "../../../src/core/config.ts";
import { createLinearTracker, ISSUE_FIELDS } from "../../../src/trackers/linear.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

type Sent = { query: string; variables: Record<string, unknown> };

function recorder(answers: unknown[]) {
  const sent: Sent[] = [];
  return {
    sent,
    send: async (query: string, variables: Record<string, unknown>) => {
      sent.push({ query, variables });
      return answers[sent.length - 1];
    },
  };
}

const flat = (s: string) => s.replace(/\s+/g, " ");
const backlog = { id: "st-back", name: "Backlog", type: "backlog" };
const target = (labels?: unknown[]) => ({
  teams: { nodes: [{ id: "team-uuid-1", states: { nodes: [backlog] } }] },
  ...(labels === undefined ? {} : { issueLabels: { nodes: labels } }),
});
const projectAnswer = {
  projects: {
    nodes: [
      {
        id: "proj-1",
        name: "P",
        projectMilestones: { nodes: [], pageInfo: { hasNextPage: false } },
      },
    ],
  },
};
const created = {
  issueCreate: {
    success: true,
    issue: {
      identifier: "MOX-5",
      title: "T",
      url: "https://linear.test/MOX-5",
      sortOrder: -3.5,
      priority: 0,
      state: { id: "st-back", name: "Backlog" },
      inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
    },
  },
};
const input = { title: "T", description: "D", project: "P" };

describe("Linear createCard with a type and a priority", () => {
  test("a label of the team wins over a workspace label; priority is Linear's number", async () => {
    const labels = [
      { id: "L-ws", name: "Bug", team: null },
      { id: "L-team", name: "Bug", team: { key: "MOX" } },
    ];
    const { send, sent } = recorder([target(labels), projectAnswer, created]);
    const res = await createLinearTracker(connection, send).createCard({
      ...input,
      kind: "bug",
      priority: "urgent",
    });
    expect(res.ok).toBe(true);
    expect(flat(sent[0]?.query ?? "")).toContain(
      "issueLabels(first: 50, filter: { name: { eqIgnoreCase: $label } }) { nodes { id name team { key } } }",
    );
    expect(sent[0]?.variables).toEqual({ team: "MOX", label: "Bug" });
    const mutation = flat(sent[2]?.query ?? "");
    expect(mutation).toContain("$labelIds: [String!]");
    expect(mutation).toContain("$priority: Int");
    expect(mutation).toContain("labelIds: $labelIds");
    expect(mutation).toContain("priority: $priority");
    expect(sent[2]?.variables).toMatchObject({ labelIds: ["L-team"], priority: 1 });
  });

  test("a label of another team is not used", async () => {
    const { send, sent } = recorder([
      target([{ id: "L-x", name: "Feature", team: { key: "OTH" } }]),
    ]);
    const res = await createLinearTracker(connection, send).createCard({
      ...input,
      kind: "feature",
    });
    expect(res).toEqual({
      ok: false,
      error: {
        kind: "request-failed",
        detail: "no label named Feature in team MOX or the workspace",
      },
    });
    expect(sent).toHaveLength(1);
  });

  test("a workspace label is used when the team has none", async () => {
    const { send, sent } = recorder([
      target([{ id: "L-ws", name: "Feature", team: null }]),
      projectAnswer,
      created,
    ]);
    await createLinearTracker(connection, send).createCard({ ...input, kind: "feature" });
    expect(sent[2]?.variables).toMatchObject({ labelIds: ["L-ws"] });
    expect(sent[2]?.variables).not.toHaveProperty("priority");
  });

  test("with neither, no label is read and the mutation is the one sent before", async () => {
    const { send, sent } = recorder([target(), projectAnswer, created]);
    await createLinearTracker(connection, send).createCard(input);
    expect(sent).toHaveLength(3);
    expect(flat(sent[0]?.query ?? "")).not.toContain("issueLabels");
    expect(flat(sent[2]?.query ?? "")).toBe(
      flat(`mutation DevdCreate($team: String!, $state: String!, $title: String!, $description: String!, $project: String!, $milestone: String) {
        issueCreate(input: { teamId: $team, stateId: $state, title: $title, description: $description, projectId: $project, projectMilestoneId: $milestone }) { success issue { ${ISSUE_FIELDS} } }
      }`),
    );
    expect(sent[2]?.variables).toEqual({
      team: "team-uuid-1",
      state: "st-back",
      title: "T",
      description: "D",
      project: "proj-1",
      milestone: null,
    });
  });
});
