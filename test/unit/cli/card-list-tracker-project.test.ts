import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { createLinearTracker } from "../../../src/trackers/linear.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const EMPTY = "33333333-3333-4333-8333-333333333333";
const OTHER_STATE = { id: "x-sign", name: "Pending Sign-off" };

const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "DEVD_TEST_KEY",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/o/one", connection: "one", teams: ["A", "X"] } },
};

function setup() {
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "progress", name: "In Progress" },
    { id: "review", name: "In Review" },
    { id: "done", name: "Done" },
  ]);
  fake.projectList = [
    { id: P, name: "P name", url: "https://l/p" },
    { id: Q, name: "Q name", url: "https://l/q" },
    { id: EMPTY, name: "Empty", url: "https://l/e" },
  ];
  const inP = { projectId: P, project: "P name" };
  fake.put("A-1", "Todo", "one", "", { ...inP, milestone: "M2" });
  fake.put("A-2", "Backlog", "two", "", { ...inP, milestone: "M2 Planning" });
  fake.put("A-3", "In Progress", "three", "", { ...inP, milestone: "M20" });
  fake.put("A-4", "In Progress", "four", "", { ...inP, milestone: "M3" });
  fake.put("A-5", "Todo", "five", "", inP);
  fake.put("X-9", "Todo", "other team", "", {
    ...inP,
    teamKey: "X",
    state: OTHER_STATE,
    milestone: "M2",
  });
  fake.put("A-7", "Todo", "in Q", "", { projectId: Q, project: "Q name", milestone: "M2" });
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const { factory } = fakeFactory({ one: fake });
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(1_000);
  async function cli(argv: readonly string[], tracker: CliDeps["tracker"] = factory) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY: "k" },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main(["card", ...argv, "--project", "p"], deps);
    return { code, out, err };
  }
  function withStore<T>(f: (s: Store) => T): T {
    const store = Store.open(dbPath, clock);
    if (!store.ok) throw new Error("store");
    try {
      return f(store.value);
    } finally {
      store.value.close();
    }
  }
  const cached = () => withStore((s) => s.listTrackerCards());
  const seedOld = (id: string) =>
    withStore((s) =>
      s.upsertTrackerCard({
        connection: "one",
        linear_id: LinearId.parse(id),
        title: "old title",
        state_id: "old",
        state_name: "Old",
        url: "https://old",
        refreshed_at: 1,
      }),
    );
  return { fake, cli, cached, seedOld };
}

const Listed = z.array(z.object({ id: z.string(), state: z.string() }));
const ids = (out: string) =>
  Listed.parse(JSON.parse(out))
    .map((c) => c.id)
    .sort();
const listCalls = (f: FakeTracker) => f.calls.filter((c) => c.op === "cardsOfProject");

describe("card list --tracker-project", () => {
  test("lists every card of the project in any state and team, and caches each", async () => {
    const t = setup();
    t.seedOld("A-2");
    const res = await t.cli(["list", "--tracker-project", P, "--json"]);
    expect(res.code).toBe(0);
    expect(ids(res.out)).toEqual(["A-1", "A-2", "A-3", "A-4", "A-5", "X-9"]);
    expect(Listed.parse(JSON.parse(res.out)).map((c) => [c.id, c.state])).toEqual([
      ["A-1", "Todo"],
      ["A-2", "Backlog"],
      ["A-3", "In Progress"],
      ["A-4", "In Progress"],
      ["A-5", "Todo"],
      ["X-9", "Pending Sign-off"],
    ]);
    expect(t.cached().map((r) => [String(r.linear_id), r.title, r.state_id, r.state_name])).toEqual(
      [
        ["A-1", "one", "todo", "Todo"],
        ["A-2", "two", "backlog", "Backlog"],
        ["A-3", "three", "progress", "In Progress"],
        ["A-4", "four", "progress", "In Progress"],
        ["A-5", "five", "todo", "Todo"],
        ["X-9", "other team", "x-sign", "Pending Sign-off"],
      ],
    );
  });

  test("a project with no cards prints what an empty list prints and caches nothing", async () => {
    const t = setup();
    t.seedOld("A-1");
    const before = t.cached();
    const json = await t.cli(["list", "--tracker-project", EMPTY, "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual([]);
    const text = await t.cli(["list", "--tracker-project", EMPTY]);
    const bare = setup();
    bare.fake.cards.clear();
    const plain = await bare.cli(["list"]);
    expect(text.code).toBe(0);
    expect(text.out).toBe(plain.out);
    expect(listCalls(t.fake)).toHaveLength(2);
    expect(t.cached()).toEqual(before);
  });

  test("a project name gives the same cards; an unknown name reads no card", async () => {
    const t = setup();
    const byName = await t.cli(["list", "--tracker-project", "P name", "--json"]);
    expect(byName.code).toBe(0);
    expect(ids(byName.out)).toEqual(["A-1", "A-2", "A-3", "A-4", "A-5", "X-9"]);
    expect(ids(byName.out)).not.toContain("A-7");
    const before = listCalls(t.fake).length;
    const bad = await t.cli(["list", "--tracker-project", "Nope"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("Nope");
    expect(listCalls(t.fake)).toHaveLength(before);
  });

  test("a failed read exits 1 and prints no list", async () => {
    const t = setup();
    t.fake.failOps.add("cardsOfProject");
    const res = await t.cli(["list", "--tracker-project", P]);
    expect(res.code).toBe(1);
    expect(res.out).toBe("");
  });

  test("a second page that fails through the Linear adapter prints no list", async () => {
    const t = setup();
    const answers: unknown[] = [
      {
        issues: {
          nodes: [
            {
              identifier: "A-1",
              title: "one",
              url: "https://l/A-1",
              sortOrder: 1,
              priority: 0,
              state: { id: "todo", name: "Todo" },
              projectMilestone: null,
              project: { id: P, name: "P name" },
              inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
            },
          ],
          pageInfo: { hasNextPage: true, endCursor: "c1" },
        },
      },
      new Error("second page down"),
    ];
    const sent: unknown[] = [];
    const res = await t.cli(["list", "--tracker-project", P], (_name, connection) =>
      createLinearTracker(connection, async (query, variables) => {
        sent.push({ query, variables });
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return next;
      }),
    );
    expect(sent).toHaveLength(2);
    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(t.cached()).toEqual([]);
  });

  test("it cannot be used with --ready or --backlog", async () => {
    const t = setup();
    for (const flag of ["--ready", "--backlog"]) {
      const res = await t.cli(["list", "--tracker-project", P, flag]);
      expect(res.code).toBe(2);
      expect(res.err).toContain("--tracker-project cannot be used with --ready or --backlog");
    }
    expect(t.fake.calls).toEqual([]);
  });

  test("--milestone keeps the named milestone and its sub-milestones", async () => {
    const t = setup();
    const res = await t.cli(["list", "--tracker-project", P, "--milestone", "M2", "--json"]);
    expect(res.code).toBe(0);
    expect(ids(res.out)).toEqual(["A-1", "A-2", "X-9"]);
  });

  test("each line ends with the milestone, and the reads are the ones needed", async () => {
    const t = setup();
    const res = await t.cli(["list", "--tracker-project", P]);
    const lines = res.out.trim().split("\n");
    expect(lines).toContain("A-1  Todo  one  milestone: M2");
    expect(lines).toContain("A-5  Todo  five  milestone: none");
    expect(t.fake.calls).toEqual([{ op: "cardsOfProject", projectId: P }]);
    const named = setup();
    await named.cli(["list", "--tracker-project", "P name"]);
    expect(named.fake.calls).toEqual([{ op: "projects" }, { op: "cardsOfProject", projectId: P }]);
  });
});

describe("card show", () => {
  test("shows a card of another team with its state", async () => {
    const t = setup();
    const res = await t.cli(["show", "X-9"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("X-9  Pending Sign-off  other team");
  });
});
