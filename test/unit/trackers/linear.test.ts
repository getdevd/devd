import { describe, expect, test } from "bun:test";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { createLinearTracker, ISSUE_FIELDS, STATES_QUERY } from "../../../src/trackers/linear.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

type Sent = { query: string; variables: Record<string, unknown> };

function recorder(answers: (unknown | Error)[]): {
  send: (q: string, v: Record<string, unknown>) => Promise<unknown>;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  return {
    sent,
    send: async (query, variables) => {
      sent.push({ query, variables });
      const next = answers[sent.length - 1];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

const flat = (s: string) => s.replace(/\s+/g, " ");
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
const target = (states: unknown[]) => ({
  teams: { nodes: [{ id: "team-uuid-1", states: { nodes: states } }] },
});
const todo = { id: "st-todo", name: "Todo", type: "unstarted" };
const backlog = { id: "st-back", name: "Backlog", type: "backlog" };
const input = { title: "T", description: "D", project: "P", milestone: "M1" };
const projectAnswer = {
  projects: {
    nodes: [
      {
        id: "proj-1",
        name: "P",
        projectMilestones: {
          nodes: [{ id: "ms-1", name: "M1" }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    ],
  },
};

describe("Linear queries", () => {
  // Linear multiplies nested page sizes into a query's complexity and refuses more than
  // 10000. teams() without `first` takes the default page size, which went over it.
  test("the states query asks for one team and between 1 and 100 states", () => {
    expect(STATES_QUERY).toContain("teams(first: 1,");
    const states = /\bstates\(first:\s*(\d+)\)/.exec(STATES_QUERY)?.[1];
    expect(states).toBeDefined();
    // A page of zero states would list no state at all and still pass the cap.
    expect(Number(states)).toBeGreaterThanOrEqual(1);
    expect(Number(states)).toBeLessThanOrEqual(100);
  });

  test("the states query asks for each state's type", () => {
    expect(flat(STATES_QUERY)).toContain("nodes { id name type }");
  });

  test("states() keeps the type of each state", async () => {
    const s = { id: "s1", name: "Todo", type: "unstarted" };
    const { send } = recorder([{ teams: { nodes: [{ states: { nodes: [s] } }] } }]);
    const res = await createLinearTracker(connection, send).states();
    expect(res).toEqual({ ok: true, value: [s] });
  });

  test("a state without a type is a bad response", async () => {
    const { send } = recorder([
      { teams: { nodes: [{ states: { nodes: [{ id: "s1", name: "Todo" }] } }] } },
    ]);
    const res = await createLinearTracker(connection, send).states();
    expect(!res.ok && res.error.kind).toBe("bad-response");
  });
});

describe("Linear createCard", () => {
  test("looks up the team, then creates the card in its backlog state", async () => {
    const { send, sent } = recorder([target([todo, backlog]), projectAnswer, created]);
    const res = await createLinearTracker(connection, send).createCard(input);
    expect(sent).toHaveLength(3);
    const first = sent[0] ?? { query: "", variables: {} };
    const second = sent[2] ?? { query: "", variables: {} };
    expect(flat(first.query)).toContain("teams(first: 1, filter: { key: { eq: $team } })");
    expect(flat(first.query)).toContain(
      "nodes { id states(first: 100) { nodes { id name type } } }",
    );
    expect(first.variables).toEqual({ team: "MOX" });
    expect(flat(second.query)).toContain(
      "issueCreate(input: { teamId: $team, stateId: $state, title: $title, description: $description, projectId: $project, projectMilestoneId: $milestone })",
    );
    expect(ISSUE_FIELDS).toContain("identifier title url");
    expect(ISSUE_FIELDS).toContain("state { id name type }");
    expect(flat(second.query)).toContain(`success issue { ${flat(ISSUE_FIELDS)} }`);
    // Written out, so a field dropped from the constant is caught.
    const mutation = flat(second.query);
    expect(mutation).toContain(
      "success issue { identifier title url sortOrder priority state { id name type }",
    );
    expect(mutation).toContain("inverseRelations(first: 10) {");
    expect(mutation).toContain("nodes { type issue { identifier state { type } } }");
    expect(mutation).toContain("pageInfo { hasNextPage }");
    expect(second.variables).toEqual({
      team: "team-uuid-1",
      state: "st-back",
      title: "T",
      description: "D",
      project: "proj-1",
      milestone: "ms-1",
    });
    expect(sent[1]?.variables).toEqual({ name: "P", team: "MOX" });
    expect(res.ok ? String(res.value.id) : null).toBe("MOX-5");
    expect(res.ok && res.value.state).toEqual({ id: "st-back", name: "Backlog" });
    expect(res.ok && res.value.rank).toBe(-3.5);
    expect(res.ok && res.value.blockersComplete).toBe(true);
  });

  test("a team with no backlog-type state gets no mutation", async () => {
    const decoy = { id: "st-decoy", name: "Backlog", type: "unstarted" };
    const { send, sent } = recorder([target([decoy])]);
    const res = await createLinearTracker(connection, send).createCard(input);
    expect(res).toEqual({
      ok: false,
      error: { kind: "request-failed", detail: "team MOX has no state of type backlog" },
    });
    expect(sent).toHaveLength(1);
  });

  test("an unknown project or milestone gets no mutation", async () => {
    const none = recorder([target([backlog]), { projects: { nodes: [] } }]);
    const res = await createLinearTracker(connection, none.send).createCard(input);
    expect(res).toEqual({
      ok: false,
      error: { kind: "request-failed", detail: 'no project named "P" in team MOX' },
    });
    expect(none.sent).toHaveLength(2);
    const bad = recorder([target([backlog]), projectAnswer]);
    const res2 = await createLinearTracker(connection, bad.send).createCard({
      ...input,
      milestone: "M9",
    });
    expect(!res2.ok && res2.error.kind).toBe("bad-response");
    expect(bad.sent).toHaveLength(2);
  });

  test("a milestone on a later page is found, and a duplicate there is ambiguous", async () => {
    const firstPage = {
      projects: {
        nodes: [
          {
            id: "proj-1",
            name: "P",
            projectMilestones: {
              nodes: [{ id: "ms-1", name: "M1" }],
              pageInfo: { hasNextPage: true, endCursor: "c1" },
            },
          },
        ],
      },
    };
    const later = (nodes: unknown[]) => ({
      project: { projectMilestones: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } },
    });
    const ok = recorder([
      target([backlog]),
      firstPage,
      later([{ id: "ms-7", name: "M7" }]),
      created,
    ]);
    await createLinearTracker(connection, ok.send).createCard({ ...input, milestone: "M7" });
    expect(ok.sent[2]?.variables).toEqual({ id: "proj-1", after: "c1" });
    expect(ok.sent[3]?.variables).toMatchObject({ milestone: "ms-7" });
    const dup = recorder([target([backlog]), firstPage, later([{ id: "ms-9", name: "M1" }])]);
    const res = await createLinearTracker(connection, dup.send).createCard(input);
    expect(!res.ok && res.error.kind).toBe("bad-response");
    expect(!res.ok && "detail" in res.error && res.error.detail).toContain("ambiguous");
    expect(dup.sent).toHaveLength(3);
  });

  test("an unknown team gets no mutation", async () => {
    const { send, sent } = recorder([{ teams: { nodes: [] } }]);
    const res = await createLinearTracker(connection, send).createCard(input);
    expect(res).toEqual({
      ok: false,
      error: { kind: "request-failed", detail: "no team with key MOX" },
    });
    expect(sent).toHaveLength(1);
  });

  test.each([
    ["success false", { issueCreate: { success: false, issue: created.issueCreate.issue } }],
    ["issue null", { issueCreate: { success: true, issue: null } }],
  ])("%s is a failed request", async (_name, answer) => {
    const { send } = recorder([target([backlog]), projectAnswer, answer]);
    const res = await createLinearTracker(connection, send).createCard(input);
    expect(res).toEqual({
      ok: false,
      error: { kind: "request-failed", detail: "Linear did not create the card" },
    });
  });

  test("a send that throws is a failed request with its message", async () => {
    const { send } = recorder([new Error("boom")]);
    const res = await createLinearTracker(connection, send).createCard(input);
    expect(res).toEqual({ ok: false, error: { kind: "request-failed", detail: "boom" } });
  });
});

describe("a single-card read holds every comment", () => {
  const issue = (cursor: string | null) => ({
    identifier: "MOX-5",
    title: "T",
    url: "https://linear.test/MOX-5",
    sortOrder: 1,
    priority: 0,
    state: { id: "st-back", name: "Backlog" },
    inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
    description: "D",
    comments: {
      nodes: [{ id: cursor === null ? "k1" : "k2", body: cursor === null ? "first" : "later" }],
      pageInfo: { hasNextPage: cursor === null, endCursor: cursor === null ? "c1" : null },
    },
  });

  test("a comment past the first page is read", async () => {
    const { send, sent } = recorder([
      { issue: issue(null) },
      { issue: { comments: issue("c1").comments } },
    ]);
    const res = await createLinearTracker(connection, send).card(LinearId.parse("MOX-5"));
    expect(res.ok && res.value.comments).toEqual(["first", "later"]);
    expect(sent[1]?.variables).toMatchObject({ after: "c1" });
  });
});

describe("a card's priority", () => {
  const issueWith = (extra: Record<string, unknown>) => ({
    identifier: "MOX-5",
    title: "T",
    url: "https://linear.test/MOX-5",
    sortOrder: 1,
    state: { id: "st-back", name: "Backlog" },
    inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
    ...extra,
  });
  const read = async (extra: Record<string, unknown>) => {
    const { send, sent } = recorder([
      { issues: { nodes: [issueWith(extra)], pageInfo: { hasNextPage: false } } },
    ]);
    const res = await createLinearTracker(connection, send).cardsInStates(["st-back"]);
    return { res, sent };
  };

  test("the query asks for priority and the card holds it", async () => {
    const { res, sent } = await read({ priority: 2 });
    expect(flat(sent[0]?.query ?? "")).toContain("priority");
    expect(res.ok && res.value[0]?.priority).toBe(2);
  });

  test.each([
    ["missing", {}],
    ["out of range", { priority: 7 }],
    ["not an integer", { priority: 1.5 }],
  ])("a priority that is %s is a bad-response error", async (_name, extra) => {
    const { res } = await read(extra);
    expect(!res.ok && res.error.kind).toBe("bad-response");
  });
});

describe("a card's project", () => {
  test("a detail read distinguishes omitted membership from an explicitly unassigned card", async () => {
    const pageInfo = { hasNextPage: false, endCursor: null };
    const issue = {
      identifier: "MOX-5",
      title: "T",
      url: "https://linear.test/MOX-5",
      sortOrder: 1,
      priority: 0,
      state: { id: "st-back", name: "Backlog" },
      inverseRelations: { nodes: [], pageInfo },
      description: "Text",
      comments: { nodes: [], pageInfo },
    };
    const { send } = recorder([{ issue }, { issue: { ...issue, project: null } }]);
    const tracker = createLinearTracker(connection, send);
    const id = LinearId.parse("MOX-5");
    const absent = await tracker.card(id);
    const unassigned = await tracker.card(id);
    expect(absent.ok && absent.value).toMatchObject({ projectId: null, projectMissing: true });
    expect(unassigned.ok && unassigned.value.projectId).toBeNull();
    expect(unassigned.ok && unassigned.value.projectMissing).toBeUndefined();
  });

  test("the cardProject query asks for the project id and name, and the result keeps both", async () => {
    const { send, sent } = recorder([{ issue: { project: { id: "P1", name: "demo 1.5" } } }]);
    const res = await createLinearTracker(connection, send).cardProject(LinearId.parse("MOX-5"));
    expect(flat(sent[0]?.query ?? "")).toContain("project { id name }");
    expect(res).toEqual({ ok: true, value: { id: "P1", name: "demo 1.5" } });
  });
});

describe("a card's base cards", () => {
  test("blockedBy reads the relations through all pages and returns id and state", async () => {
    const rel = (type: string, identifier: string, name: string) => ({
      type,
      issue: { identifier, state: { name } },
    });
    const { send, sent } = recorder([
      {
        issue: {
          inverseRelations: {
            nodes: [rel("blocks", "MOX-2", "Done"), rel("related", "MOX-9", "Todo")],
            pageInfo: { hasNextPage: true, endCursor: "c1" },
          },
        },
      },
      {
        issue: {
          inverseRelations: {
            nodes: [rel("blocks", "MOX-3", "In Progress")],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    ]);
    const res = await createLinearTracker(connection, send).blockedBy(LinearId.parse("MOX-1"));
    expect(sent).toHaveLength(2);
    expect(flat(sent[0]?.query ?? "")).toContain("inverseRelations");
    expect(sent[1]?.variables).toMatchObject({ after: "c1" });
    expect(res).toEqual({
      ok: true,
      value: [
        { id: LinearId.parse("MOX-2"), state: "Done" },
        { id: LinearId.parse("MOX-3"), state: "In Progress" },
      ],
    });
  });
});
