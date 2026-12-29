import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { createLinearTracker } from "../../../src/trackers/linear.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const COMMIT = "c".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const STATES_DELAY_MS = 200;
const NAMES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const STATES = [
  { id: "todo", name: "Todo", type: "unstarted" },
  { id: "prog", name: "In Progress", type: "started" },
  { id: "review", name: "In Review", type: "started" },
  { id: "backlog", name: "Backlog", type: "backlog" },
  { id: "done", name: "Done", type: "completed" },
  { id: "canceled", name: "Canceled", type: "canceled" },
];
/** The workspace's projects, read in two pages. */
const PROJECTS = [
  [
    { id: "proj-1", name: "p1", url: "u" },
    { id: "proj-2", name: "p2", url: "u" },
  ],
  [{ id: "proj-3", name: "p3", url: "u" }],
];

/** The operation name of a GraphQL request: `query DevdStates(...)` gives `DevdStates`. */
const opOf = (query: string) => /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "?";

/** The tracker method that sends each operation, as `tracker_calls` names it. */
const METHOD: Record<string, string> = {
  DevdStates: "states",
  DevdCards: "cardsInStates",
  DevdCardTimes: "openCardTimes",
  DevdDoneAmong: "doneAmong",
  DevdProjects: "projects",
  DevdOpenMilestones: "openMilestones",
  DevdCard: "card",
  DevdComments: "card",
  DevdSubIssues: "hasSubIssues",
};

type Card = { id: string; state: string; project: string };

const Filter = z.object({
  state: z.object({ id: z.object({ in: z.array(z.string()) }) }),
  updatedAt: z.object({ gt: z.string() }).optional(),
});
/** The state ids of a `DevdCards` request's filter. */
const statesOf = (variables: Record<string, unknown>): string[] =>
  Filter.parse(variables.filter).state.id.in;
/** The `updatedAt` bound of a `DevdCards` request's filter, or "" when it has none. */
const updatedOf = (variables: Record<string, unknown>): string =>
  Filter.parse(variables.filter).updatedAt?.gt ?? "";

/** One Linear team behind a GraphQL `send`: it answers by operation name and records each request. */
function team(key: string, cards: readonly Card[]) {
  const requests: { op: string; variables: Record<string, unknown> }[] = [];
  const issue = (c: Card) => {
    const state = STATES.find((s) => s.id === c.state) ?? STATES[0];
    const project = PROJECTS.flat().find((p) => p.id === c.project);
    return {
      identifier: c.id,
      title: `card ${c.id}`,
      url: "u",
      sortOrder: 1,
      priority: 0,
      state: { id: state?.id, name: state?.name },
      project: project === undefined ? null : { id: project.id, name: project.name },
      projectMilestone: { id: `${c.project}-m1`, name: "M1", sortOrder: 1 },
      inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
    };
  };
  const send = async (query: string, variables: Record<string, unknown>): Promise<unknown> => {
    const op = opOf(query);
    requests.push({ op, variables });
    switch (op) {
      case "DevdStates":
        await realClock.sleep(STATES_DELAY_MS);
        return { teams: { nodes: [{ states: { nodes: STATES } }] } };
      case "DevdCards": {
        const wanted = new Set(statesOf(variables));
        return {
          issues: {
            nodes: cards.filter((c) => wanted.has(c.state)).map(issue),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      }
      case "DevdProjects": {
        const second = variables.after === "page-2";
        return {
          projects: {
            nodes: PROJECTS[second ? 1 : 0],
            pageInfo: second
              ? { hasNextPage: false, endCursor: null }
              : { hasNextPage: true, endCursor: "page-2" },
          },
        };
      }
      case "DevdOpenMilestones":
        return {
          project: {
            projectMilestones: {
              nodes: [
                {
                  id: `${String(variables.id)}-m1`,
                  name: "M1",
                  sortOrder: 1,
                  issues: { nodes: [{ identifier: `${key}-1` }] },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        };
      case "DevdCard": {
        const card = cards.find((c) => c.id === variables.id);
        return {
          issue:
            card === undefined
              ? null
              : {
                  ...issue(card),
                  description: "",
                  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                },
        };
      }
      default:
        throw new Error(`fake Linear: no answer for ${op}`);
    }
  };
  const count = (op: string) => requests.filter((r) => r.op === op).length;
  return { send, requests, count };
}

/**
 * Parks each Todo card in every project, so the tick's admission check leaves it alone and no
 * start reads it: this test counts the reads of the groom pass.
 */
function parkTodoCards(store: Store, teams: readonly (readonly Card[])[]) {
  for (const card of teams.flat())
    if (card.state === "todo")
      for (const project of ["p1", "p2", "p3"])
        recordPark(store, { card: card.id, project, reason: "fixture", by: "tl:p", until: null });
}

test("one poll reads each Linear list once per connection and logs each request", async () => {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const logPath = join(dir, "devd.log");
  const home = homeWith({
    claude_model: "fake",
    machines: { hq: { slots: 4 } },
    log_path: logPath,
    linear: { key_file: keyFile },
    connections: {
      c1: { kind: "linear", workspace: "w", team: "A", api_key_env: "K1", states: NAMES },
      c2: { kind: "linear", workspace: "w", team: "B", api_key_env: "K2", states: NAMES },
    },
    projects: {
      p1: { repo: "/r/o/p1", connection: "c1" },
      p2: { repo: "/r/o/p2", connection: "c1" },
      p3: { repo: "/r/o/p3", connection: "c2" },
    },
  });
  // Open cards of each connection, and 10 pending landed cards each whose check failed.
  const cardsOf = (key: string, projects: readonly string[]): Card[] => {
    const open: Card[] = projects.flatMap((project, i) => [
      { id: `${key}-${i * 2 + 1}`, state: "todo", project },
      { id: `${key}-${i * 2 + 2}`, state: "backlog", project },
    ]);
    const landed = Array.from({ length: 10 }, (_, i) => ({
      id: `${key}-${100 + i}`,
      state: "review",
      project: projects[i % projects.length] ?? "",
    }));
    return [...open, ...landed, { id: `${key}-200`, state: "done", project: projects[0] ?? "" }];
  };
  const teams = {
    c1: team("A", cardsOf("A", ["proj-1", "proj-2"])),
    c2: team("B", cardsOf("B", ["proj-3"])),
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  parkTodoCards(store, [cardsOf("A", ["proj-1", "proj-2"]), cardsOf("B", ["proj-3"])]);
  const landedOf: readonly (readonly [string, string])[] = [
    ["c1", "A"],
    ["c2", "B"],
  ];
  for (const [connection, key] of landedOf) {
    for (let i = 0; i < 10; i++) {
      const card = `${key}-${100 + i}`;
      store.appendEvent("card.landed", { card, connection });
      store.recordLanding(CardId.parse(card), COMMIT);
      store.recordPmvVerdict(
        {
          card_id: CardId.parse(card),
          commit_sha: COMMIT,
          verdict: "FAIL",
          criteria: JSON.stringify([{ n: 1, verdict: "FAIL", evidence: "e" }]),
        },
        USAGE,
      );
    }
  }
  store.close();

  const opens: Record<string, number> = { c1: 0, c2: 0 };
  let errText = "";
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const code = await main(["poll"], {
    ...depsFor(
      { home, clock, env: { K1: "key", K2: "key" } },
      () => {},
      (t) => {
        errText += t;
      },
    ),
    runner: () => runner,
    tracker: (name, connection) => {
      opens[name] = (opens[name] ?? 0) + 1;
      const fake = name === "c1" ? teams.c1 : teams.c2;
      return createLinearTracker(connection, fake.send);
    },
  });
  expect(errText).not.toContain("uncaught");
  expect(code).toBeGreaterThanOrEqual(0);

  for (const [name, fake] of Object.entries(teams)) {
    // Several rules opened the connection; nothing was written to the tracker.
    expect(opens[name]).toBeGreaterThan(2);
    expect(fake.requests.filter((r) => !(r.op in METHOD))).toEqual([]);
    expect(fake.count("DevdStates")).toBe(1);
    // The project list in full, both pages, once.
    expect(
      fake.requests.filter((r) => r.op === "DevdProjects").map((r) => r.variables.after),
    ).toEqual([null, "page-2"]);
    const milestoneIds = fake.requests
      .filter((r) => r.op === "DevdOpenMilestones")
      .map((r) => String(r.variables.id));
    expect(milestoneIds.length).toBeGreaterThan(0);
    expect(new Set(milestoneIds).size).toBe(milestoneIds.length);
    // One request per distinct set of states (and time filter) the rules asked for.
    const sets = fake.requests
      .filter((r) => r.op === "DevdCards")
      .map((r) => `${[...statesOf(r.variables)].sort().join(",")}@${updatedOf(r.variables)}`);
    expect(sets.length).toBeGreaterThan(0);
    expect(new Set(sets).size).toBe(sets.length);
    // Every pending card is in the open read. The only per-card read is the groom pass of each
    // project of the connection, which needs the card text: at most one read per project.
    expect(fake.count("DevdCard")).toBeLessThanOrEqual(name === "c1" ? 2 : 1);
    // The groom pass also reads the sub-issues of the card it would pick: at most one per project.
    expect(fake.count("DevdSubIssues")).toBeLessThanOrEqual(name === "c1" ? 2 : 1);
  }
  expect(Object.values(teams).map((t) => t.count("DevdOpenMilestones"))).toEqual([2, 1]);

  const records = readFileSync(logPath, "utf8")
    .split("\n")
    .filter((l) => l.includes('"tracker_calls"'))
    .map((l) => JSON.parse(l));
  const logged = Object.fromEntries(records.map((r) => [r.method, r.calls]));
  const sent: Record<string, number> = {};
  for (const fake of Object.values(teams))
    for (const r of fake.requests) {
      const method = METHOD[r.op] ?? r.op;
      sent[method] = (sent[method] ?? 0) + 1;
    }
  expect(logged).toEqual(sent);
  const states = records.find((r) => r.method === "states");
  expect(states.calls).toBe(2);
  expect(states.max_ms).toBeGreaterThanOrEqual(STATES_DELAY_MS);
  expect(states.total_ms).toBeGreaterThanOrEqual(STATES_DELAY_MS * states.calls);
});
