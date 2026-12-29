import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { createLinearTracker, Issue, toCard } from "../../../src/trackers/linear.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

const node = (over: Record<string, unknown> = {}) => ({
  identifier: "MOX-1",
  title: "T",
  url: "https://linear.test/MOX-1",
  sortOrder: 1,
  priority: 0,
  state: { id: "s", name: "Todo" },
  createdAt: "2026-10-20T09:45:38.424Z",
  labels: { nodes: [{ name: "bug" }, { name: "Feature" }] },
  projectMilestone: { id: "m", name: "M3", sortOrder: 2.52 },
  project: { id: "p1", name: "devd" },
  inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
  relations: {
    nodes: [
      { type: "blocks", relatedIssue: { identifier: "MOX-2", state: { type: "started" } } },
      { type: "blocks", relatedIssue: { identifier: "MOX-3", state: { type: "completed" } } },
      { type: "related", relatedIssue: { identifier: "MOX-4", state: { type: "started" } } },
    ],
    pageInfo: { hasNextPage: false },
  },
  ...over,
});

const card = (over?: Record<string, unknown>) => toCard(Issue.parse(node(over)));

describe("toCard: the card order fields", () => {
  test("reads time, kind, milestone order, project and blocks", () => {
    expect(card()).toMatchObject({
      createdAt: 1792489538424,
      kind: "bug",
      milestoneOrder: 2.52,
      projectId: "p1",
      blocks: [
        { id: "MOX-2", open: true, started: true },
        { id: "MOX-3", open: false, started: false },
      ],
      blocksComplete: true,
    });
  });

  test("kind follows the labels, and blocksComplete follows the page info", () => {
    expect(card({ labels: { nodes: [{ name: "Feature" }] } }).kind).toBe("feature");
    expect(card({ labels: { nodes: [] } }).kind).toBeNull();
    const more = { nodes: [], pageInfo: { hasNextPage: true } };
    expect(card({ relations: more }).blocksComplete).toBe(false);
  });

  test("old captures without the new fields still parse", () => {
    const file = JSON.parse(
      readFileSync(join(import.meta.dir, "../../fixtures/linear/ready-cards.json"), "utf8"),
    );
    const nodes: unknown[] = file.open.data.issues.nodes;
    expect(nodes.length).toBeGreaterThan(0);
    for (const n of nodes) {
      expect(toCard(Issue.parse(n))).toMatchObject({
        createdAt: 0,
        kind: null,
        milestoneOrder: null,
        blocks: [],
        blocksComplete: true,
      });
    }
  });
});

describe("LinearTracker", () => {
  test("cardsInStates asks for the new fields", async () => {
    const queries: string[] = [];
    const send = async (query: string) => {
      queries.push(query);
      return { issues: { nodes: [], pageInfo: { hasNextPage: false } } };
    };
    await createLinearTracker(connection, send).cardsInStates(["s"]);
    const text = queries.join(" ").replace(/\s+/g, " ");
    expect(text).toContain("createdAt");
    expect(text).toContain("labels(first: 10)");
    expect(text).toContain("relations(first: 10)");
    expect(text).toContain("projectMilestone { id name sortOrder }");
  });

  test("openMilestones keeps milestones with an open card, lowest order first", async () => {
    const sent: { query: string; variables: Record<string, unknown> }[] = [];
    const open = { nodes: [{ identifier: "MOX-1" }] };
    const pages = [
      {
        project: {
          projectMilestones: {
            nodes: [
              { id: "m3", name: "M3", sortOrder: 2.52, issues: open },
              { id: "m2", name: "M2", sortOrder: 2, issues: { nodes: [] } },
            ],
            pageInfo: { hasNextPage: true, endCursor: "c1" },
          },
        },
      },
      {
        project: {
          projectMilestones: {
            nodes: [{ id: "m1", name: "M1", sortOrder: 1, issues: open }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    ];
    const send = async (query: string, variables: Record<string, unknown>) => {
      sent.push({ query, variables });
      return pages[sent.length - 1];
    };
    const tracker = createLinearTracker(connection, send);
    expect(tracker.openMilestones).toBeDefined();
    const res = await tracker.openMilestones("p1");
    expect(res).toEqual({
      ok: true,
      value: [
        { id: "m1", name: "M1", sortOrder: 1 },
        { id: "m3", name: "M3", sortOrder: 2.52 },
      ],
    });
    expect(sent).toHaveLength(2);
    for (const s of sent) {
      expect(s.variables.id).toBe("p1");
      expect(s.query.replace(/\s+/g, " ")).toContain(
        'issues(first: 1, filter: { state: { type: { nin: ["completed", "canceled", "duplicate"] } } })',
      );
    }
    expect(sent[1]?.variables.after).toBe("c1");
  });
});

describe("FakeTracker.openMilestones", () => {
  test("lists milestones of open cards in order", async () => {
    const fake = new FakeTracker([
      { id: "s-todo", name: "Todo" },
      { id: "s-prog", name: "In Progress" },
      { id: "s-done", name: "Done" },
    ]);
    const base = { projectId: "p1" };
    fake.put("A-1", "Todo", "a", "", { ...base, milestone: "A", milestoneOrder: 2 });
    fake.put("A-2", "Done", "b", "", { ...base, milestone: "B", milestoneOrder: 1 });
    fake.put("A-3", "In Progress", "c", "", { ...base, milestone: "C", milestoneOrder: 3 });
    expect(fake.openMilestones).toBeDefined();
    const res = await fake.openMilestones("p1");
    expect(res.ok && res.value.map((m) => m.name)).toEqual(["A", "C"]);
  });
});

describe("devd card show --json", () => {
  test("prints the card order fields", async () => {
    const fake = new FakeTracker([{ id: "s-todo", name: "Todo" }]);
    fake.put("A-1", "Todo", "t", "", {
      createdAt: 5,
      priority: 3,
      kind: "bug",
      milestoneOrder: 2.5,
      blocks: [{ id: LinearId.parse("A-2"), open: true, started: false }],
    });
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        connections: { one: { ...connection, team: "A", api_key_env: "DEVD_TEST_KEY" } },
        projects: { p1: { repo: "/r/o/one", connection: "one" } },
      }),
    );
    let out = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, DEVD_TEST_KEY: "k" },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: fakeFactory({ one: fake }).factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    expect(await main(["card", "show", "A-1", "--project", "p1", "--json"], deps)).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      created_at: 5,
      priority: 3,
      kind: "bug",
      milestone_order: 2.5,
      blocks: [{ id: "A-2", open: true, started: false }],
    });
  });
});
