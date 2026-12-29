/** The tick done step for a card of a named connection reads the tracker team key, not the card key. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { setLinearEndpointsForTests } from "../../../src/trackers/app-token.ts";
import { linearTrackerLogging } from "../../../src/trackers/linear.ts";
import { tempDir } from "../../helpers/tmp.ts";

beforeAll(() => setBareIdCompat(false));
afterAll(() => setBareIdCompat(true));

const KEY = "lower-workspace_MOX-3306";
const COMMIT = "c".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-review", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];

let server: ReturnType<typeof Bun.serve>;
let teamKeys: string[];
let stateName: string;
let comments: string[];
const issue = () => ({
  identifier: "MOX-3306",
  title: "A card",
  url: "u",
  sortOrder: 1,
  priority: 0,
  state: STATES.find((s) => s.name === stateName),
  description: "## Goal\n\nDo it.",
  comments: {
    nodes: comments.map((body, i) => ({ id: `c${i}`, body })),
    pageInfo: { hasNextPage: false, endCursor: null },
  },
  relations: { nodes: [], pageInfo: { hasNextPage: false } },
  inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
});

const Request = z.object({
  query: z.string(),
  variables: z.record(z.string(), z.string()).optional(),
});

/** One Linear-compatible answer; it records the team keys asked and moves the card on request. */
function answer(query: string, vars: Record<string, string>): Response {
  if (query.includes("DevdStates")) {
    teamKeys.push(vars.team ?? "");
    // Only the real team key exists, as in Linear.
    const nodes = vars.team === "MOX" ? [{ states: { nodes: STATES } }] : [];
    return Response.json({ data: { teams: { nodes } } });
  }
  if (query.includes("DevdIssueUuid")) return Response.json({ data: { issue: { id: "uuid-1" } } });
  if (query.includes("DevdComment")) {
    comments.push(vars.body ?? "");
    return Response.json({ data: { commentCreate: { success: true, comment: { id: "c1" } } } });
  }
  if (query.includes("DevdMove")) {
    stateName = STATES.find((s) => s.id === vars.state)?.name ?? stateName;
    return Response.json({ data: { issueUpdate: { success: true, issue: issue() } } });
  }
  if (query.includes("DevdCard")) return Response.json({ data: { issue: issue() } });
  return Response.json({ errors: [{ message: "unexpected query" }] });
}

beforeEach(() => {
  teamKeys = [];
  comments = [];
  stateName = "In Review";
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = Request.parse(await req.json());
      return answer(body.query, body.variables ?? {});
    },
  });
  setLinearEndpointsForTests({
    tokenUrl: `http://127.0.0.1:${server.port}/oauth/token`,
    graphqlUrl: `http://127.0.0.1:${server.port}/graphql`,
  });
});
afterEach(() => {
  setLinearEndpointsForTests(undefined);
  server.stop(true);
});

test("the done step asks for team MOX for a connection-prefixed card and reaches Done", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "local-key\n");
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "lower-workspace",
        team: "MOX",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    linear: { key_file: keyFile },
  };
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendEvent("card.landed", { card: KEY, connection: "c" });
  store.recordLanding(CardId.parse(KEY), COMMIT);
  store.recordPmvVerdict(
    {
      card_id: CardId.parse(KEY),
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  const tally = newTally();
  const { finishLanded } = await import("../../../src/tick/done.ts");
  await finishLanded(
    {
      config,
      env: { HOME: dir },
      tracker: linearTrackerLogging(undefined, clock, undefined),
      store,
      failed: false,
      tally,
    },
    clock,
    "p",
  );

  const report = `team keys received: ${JSON.stringify(teamKeys)}\nfinal state: ${stateName}\ncomments: ${comments.length}\n`;
  console.log(report);
  expect(teamKeys.length).toBeGreaterThan(0);
  expect(teamKeys.every((k) => k === "MOX")).toBe(true);
  expect(stateName).toBe("Done");
});
