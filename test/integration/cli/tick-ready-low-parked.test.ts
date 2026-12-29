/**
 * `devd tick` sends the ready-low message although 30 parked cards come first in the backlog:
 * a parked card costs no card read. The card reads go to a local fake tracker server that counts them.
 */

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { linearTrackerLogging } from "../../../src/trackers/linear.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { messagesOfKind } from "../../helpers/alarm-messages.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("the tick names the 2 unparked cards and reads only those, past 30 parked ones", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const keyFile = join(home, "linear.key");
  writeFileSync(keyFile, "k\n");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: {
        hq: { slots: 4 },
        w1: { slots: 3, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
      },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/repo/p", connection: "c" } },
      linear: { key_file: keyFile },
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const session = (name: string, role: "tl" | "engineer", card: string | null, machine = "hq") =>
    store.insertSession({
      session_id: `id-${name}`,
      name,
      role,
      card_id: card,
      project: "p",
      machine,
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: clock.now() - 600_000,
    });
  session("tl:p", "tl", null);
  session("eng:A-900", "engineer", "A-900", "w1");
  const parked = Array.from({ length: 30 }, (_, i) => `A-${100 + i}`);
  const open = ["A-200", "A-201"];
  for (const id of parked) {
    store.appendEvent("card.parked", {
      card: id,
      project: "p",
      reason: "x",
      by: "tl",
      until: null,
    });
  }
  store.close();

  const states = [
    { id: "s-back", name: "Backlog", type: "backlog" },
    { id: "s-todo", name: "Todo", type: "unstarted" },
    { id: "s-progress", name: "In Progress", type: "started" },
    { id: "s-review", name: "In Review", type: "started" },
    { id: "s-done", name: "Done", type: "completed" },
  ];
  const issue = (id: string, state: (typeof states)[number]) => ({
    identifier: id,
    title: id,
    url: `https://l/${id}`,
    sortOrder: Number(id.slice(2)),
    priority: 0,
    state,
    createdAt: "2026-11-01T00:00:00.000Z",
    startedAt: null,
    labels: { nodes: [] },
    projectMilestone: { id: "m1", name: "M1", sortOrder: 1 },
    project: { id: "pr", name: "pr" },
    relations: { nodes: [], pageInfo: { hasNextPage: false } },
    inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
  });
  const backlog = [...parked, ...open].map((id) =>
    issue(id, states[0] ?? { id: "s-back", name: "Backlog", type: "backlog" }),
  );
  const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });

  // A local server that speaks the tracker's query language for the reads of the tick.
  // It counts every card read.
  const reads: string[] = [];
  const unknown: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = z
        .object({ query: z.string(), variables: z.record(z.string(), z.unknown()) })
        .parse(await req.json());
      const name = /^\s*query (\w+)/.exec(body.query)?.[1] ?? "";
      const answers: Record<string, () => unknown> = {
        DevdStates: () => ({ teams: { nodes: [{ states: { nodes: states } }] } }),
        DevdProjects: () => ({ projects: page([{ id: "pr", name: "pr", url: "https://l/pr" }]) }),
        DevdOpenMilestones: () => ({
          project: {
            projectMilestones: page([
              { id: "m1", name: "M1", sortOrder: 1, issues: page([{ identifier: "A-200" }]) },
            ]),
          },
        }),
        DevdCards: () => {
          const wanted = z
            .object({ state: z.object({ id: z.object({ in: z.array(z.string()) }) }) })
            .parse(body.variables.filter).state.id.in;
          return { issues: page(wanted.includes("s-back") ? backlog : []) };
        },
        DevdSubIssues: () => ({ issue: { children: { nodes: [] } } }),
        DevdCard: () => {
          const id = String(body.variables.id);
          reads.push(id);
          // The Engineer on the worker has a card in progress; the tick reads it once to see it open.
          const working = states.find((x) => x.name === "In Progress");
          const found =
            id === "A-900" && working !== undefined
              ? issue(id, working)
              : backlog.find((c) => c.identifier === id);
          return { issue: found && { ...found, description: "", comments: page([]) } };
        },
      };
      const answer = answers[name];
      if (answer === undefined) unknown.push(name);
      const data = answer?.();
      return Response.json({ data });
    },
  });
  const originalFetch = globalThis.fetch;
  try {
    // The real SDK transport posts to the tracker's address; this test sends that address to the
    // local server for the length of the run.
    const realFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (url.hostname !== "api.linear.app") return realFetch(input, init);
        return realFetch(server.url, init);
      },
      { preconnect: realFetch.preconnect },
    );
    const factory = linearTrackerLogging(undefined, clock);
    const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
    const deps: CliDeps = {
      clock,
      env: { HOME: home, K: "key" },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      tick: {
        seams: {
          scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
          spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          worker: {
            live: async () =>
              ok({
                result: "ok",
                sessions: [],
                foreign: [],
                load1: 0,
                cores: 4,
                box: { n: 1, cap: 3 },
              }),
            stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
          },
        },
      },
    };
    expect(await main(["tick"], deps)).toBe(0);
    const check = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!check.ok) throw new Error(check.error.kind);
    const readylow = messagesOfKind(check.value, "ready-low", "tl:p");
    expect(readylow).toHaveLength(1);
    const text = readylow[0]?.text ?? "";
    for (const id of open) expect(text).toContain(id);
    for (const id of parked) expect(text).not.toContain(id);
    check.value.close();
    expect(unknown).toEqual([]);
    expect(reads.filter((id) => parked.includes(id))).toEqual([]);
    expect(reads.filter((id) => open.includes(id)).length).toBeLessThanOrEqual(2);
  } finally {
    globalThis.fetch = originalFetch;
    await server.stop(true);
  }
});
