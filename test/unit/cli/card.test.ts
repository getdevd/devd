import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Stand-ins for API keys. They only have to be unique enough to search for.
const MARK_ONE = "sentinel-value-one";
const MARK_TWO = "sentinel-value-two";

const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
    two: {
      kind: "linear",
      workspace: "acme-ai",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_TWO",
      states: { ready: "Ready", in_progress: "Doing", in_review: "Review", done: "Shipped" },
    },
  },
  projects: {
    p1: { repo: "/r/example-handle2/one", connection: "one" },
    p2: { repo: "/r/example-handle2/two", connection: "two" },
  },
} satisfies Config;

/**
 * Team one and team two use different state names and different state ids. Each team
 * also has a state named like the other team's ready state, with its own id: a decoy
 * that a ready filter by name instead of by this team's mapping would pick up.
 */
function teams() {
  const one = new FakeTracker([
    { id: "one-backlog", name: "Backlog", type: "backlog" },
    { id: "one-todo", name: "Todo" },
    { id: "one-ready-decoy", name: "Ready" },
    { id: "one-progress", name: "In Progress" },
    { id: "one-review", name: "In Review" },
    { id: "one-done", name: "Done" },
  ]);
  const two = new FakeTracker([
    { id: "two-backlog", name: "Backlog", type: "backlog" },
    { id: "two-ready", name: "Ready" },
    { id: "two-todo-decoy", name: "Todo" },
    { id: "two-doing", name: "Doing" },
    { id: "two-review", name: "Review" },
    { id: "two-shipped", name: "Shipped" },
  ]);
  // The same identifiers exist in both workspaces.
  one.put("A-1", "Todo", "one A-1");
  one.put("A-2", "Backlog", "one A-2");
  one.put("A-3", "Todo", "one A-3");
  one.put("A-4", "In Progress", "one A-4");
  two.put("A-1", "Ready", "two A-1");
  two.put("A-2", "Ready", "two A-2");
  two.put(
    "A-3",
    "Doing",
    "two A-3",
    "## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n",
  );
  two.put("A-5", "Backlog", "two A-5");
  return { one, two };
}

type Env = Record<string, string | undefined>;

function setup(cfg: unknown = config, fakes = teams()) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(cfg));
  const { factory, built } = fakeFactory(fakes);
  const env: Env = { HOME: home, DEVD_TEST_KEY_ONE: MARK_ONE, DEVD_TEST_KEY_TWO: MARK_TWO };
  const outputs: string[] = [];
  async function cli(argv: readonly string[], over: Env = {}, tracker: TrackerFactory = factory) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { ...env, ...over },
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
        throw new Error("devd card never reaches a reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    outputs.push(out, err);
    return { code, out, err };
  }
  const dbPath = join(home, ".devd", "devd.db");
  function cached() {
    const store = Store.open(dbPath, new FakeClock());
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return store.value.listTrackerCards();
    } finally {
      store.value.close();
    }
  }
  return { home, ...fakes, built, cli, cached, dbPath, outputs };
}

const CardJson = z.strictObject({
  connection: z.string(),
  id: z.string(),
  title: z.string(),
  state: z.string(),
  state_id: z.string(),
  url: z.string(),
  milestone: z.string().nullable(),
  project: z.string().nullable(),
  created_at: z.number(),
  kind: z.enum(["bug", "feature"]).nullable(),
  milestone_order: z.number().nullable(),
  priority: z.number(),
  blocks: z.array(z.object({ id: z.string(), open: z.boolean(), started: z.boolean() })),
});
const ReadyJson = CardJson.extend({ rank: z.number(), open_blockers: z.array(z.string()) });

function cardOf(out: string) {
  return CardJson.parse(JSON.parse(out));
}

function idsOf(out: string) {
  return z
    .array(z.union([ReadyJson, CardJson]))
    .parse(JSON.parse(out))
    .map((c) => `${c.connection}:${c.id}`);
}

describe("devd card: connection isolation", () => {
  test("read, comment, move and list --ready on project one reach only connection one", async () => {
    const t = setup();
    const show = await t.cli(["card", "show", "A-1", "--project", "p1", "--json"]);
    expect(show.code).toBe(0);
    expect(cardOf(show.out)).toMatchObject({ connection: "one", id: "A-1", title: "one A-1" });

    expect((await t.cli(["card", "comment", "A-1", "hello one", "--project", "p1"])).code).toBe(0);
    expect(t.one.comments).toEqual([{ id: "A-1", body: "hello one" }]);

    const move = await t.cli([
      "card",
      "move",
      "A-1",
      "done",
      "--override",
      "--reason",
      "connection isolation fixture",
      "--project",
      "p1",
      "--json",
    ]);
    expect(move.code).toBe(0);
    expect(cardOf(move.out)).toMatchObject({ state: "Done", state_id: "one-done" });

    const ready = await t.cli(["card", "list", "--ready", "--project", "p1", "--json"]);
    expect(idsOf(ready.out)).toEqual(["one:A-3"]);

    expect(t.two.calls).toEqual([]);
    expect(t.two.comments).toEqual([]);
    expect(t.built.map((b) => [b.name, b.apiKey])).toEqual(
      Array.from({ length: 4 }, () => ["one", MARK_ONE]),
    );
  });

  test("the same commands on project two reach only connection two", async () => {
    const t = setup();
    const show = await t.cli(["card", "show", "A-1", "--project", "p2", "--json"]);
    expect(cardOf(show.out)).toMatchObject({ connection: "two", id: "A-1", title: "two A-1" });
    expect((await t.cli(["card", "comment", "A-1", "hello two", "--project", "p2"])).code).toBe(0);
    expect(t.two.comments).toEqual([{ id: "A-1", body: "hello two" }]);
    const move = await t.cli([
      "card",
      "move",
      "A-1",
      "done",
      "--override",
      "--reason",
      "connection isolation fixture",
      "--project",
      "p2",
      "--json",
    ]);
    expect(cardOf(move.out)).toMatchObject({ state: "Shipped", state_id: "two-shipped" });
    const ready = await t.cli(["card", "list", "--ready", "--project", "p2", "--json"]);
    expect(idsOf(ready.out)).toEqual(["two:A-2"]);
    expect(t.one.calls).toEqual([]);
    expect(t.one.comments).toEqual([]);
    expect(t.built.every((b) => b.name === "two" && b.apiKey === MARK_TWO)).toBe(true);
  });

  test("moving a card to done writes each team's own state id", async () => {
    const t = setup();
    await t.cli([
      "card",
      "move",
      "A-1",
      "done",
      "--override",
      "--reason",
      "connection isolation fixture",
      "--project",
      "p1",
    ]);
    await t.cli([
      "card",
      "move",
      "A-1",
      "done",
      "--override",
      "--reason",
      "connection isolation fixture",
      "--project",
      "p2",
    ]);
    expect(t.one.calls.filter((c) => c.op === "setState")).toEqual([
      { op: "setState", id: "A-1", stateId: "one-done" },
    ]);
    expect(t.two.calls.filter((c) => c.op === "setState")).toEqual([
      { op: "setState", id: "A-1", stateId: "two-shipped" },
    ]);
  });

  test("move resolves each devd state through the team's mapping", async () => {
    const t = setup();
    const expected = { ready: "two-ready", in_progress: "two-doing", in_review: "two-review" };
    for (const [state, id] of Object.entries(expected)) {
      const res = await t.cli(["card", "move", "A-3", state, "--project", "p2", "--json"]);
      expect(cardOf(res.out).state_id).toBe(id);
    }
  });

  test("a move to a state the team lacks is refused before any change", async () => {
    const t = setup({
      ...config,
      connections: {
        ...config.connections,
        one: {
          ...config.connections.one,
          states: { ...config.connections.one.states, done: "Closed" },
        },
      },
    });
    const res = await t.cli([
      "card",
      "move",
      "A-1",
      "done",
      "--override",
      "--reason",
      "connection isolation fixture",
      "--project",
      "p1",
    ]);
    expect(res.code).toBe(1);
    expect(res.err).toContain('"Closed"');
    expect(t.one.calls.filter((c) => c.op === "setState")).toEqual([]);
  });
});

describe("devd card list --ready", () => {
  test("returns exactly the ready cards of the selected connection", async () => {
    const t = setup();
    // Add a card to each team in the other team's ready state name, which must not count.
    t.one.put("A-9", "Ready", "one A-9");
    t.two.put("A-8", "Todo", "two A-8");
    const one = await t.cli(["card", "list", "--ready", "--json", "--project", "p1"]);
    expect(one.code).toBe(0);
    expect(idsOf(one.out)).toEqual(["one:A-1", "one:A-3"]);
    expect(t.one.calls).toContainEqual({ op: "cardsInStates", stateIds: ["one-todo"] });
    const two = await t.cli(["card", "list", "--ready", "--json", "--project", "p2"]);
    expect(idsOf(two.out)).toEqual(["two:A-1", "two:A-2"]);
    expect(t.two.calls).toContainEqual({ op: "cardsInStates", stateIds: ["two-ready"] });
  });

  test("orders by age, ties by id, and --json carries rank and no open blockers", async () => {
    const t = setup();
    t.one.put("A-1", "Todo", "x", "", { rank: 3, createdAt: 400 });
    t.one.put("A-3", "Todo", "x", "", { rank: 1.5, createdAt: 100 });
    t.one.put("A-9", "Todo", "x", "", { rank: 2, createdAt: 200 });
    t.one.put("A-8", "Todo", "x", "", { rank: 2, createdAt: 200 });
    const res = await t.cli(["card", "list", "--ready", "--json", "--project", "p1"]);
    const cards = z.array(ReadyJson).parse(JSON.parse(res.out));
    expect(cards.map((c) => [c.id, c.rank, c.open_blockers])).toEqual([
      ["A-3", 1.5, []],
      ["A-8", 2, []],
      ["A-9", 2, []],
      ["A-1", 3, []],
    ]);
    const text = await t.cli(["card", "list", "--ready", "--project", "p1"]);
    expect(text.out).toBe("A-3  Todo  x\nA-8  Todo  x\nA-9  Todo  x\nA-1  Todo  x\n");
  });

  test("drops cards with an open blocker or an unread blocker page", async () => {
    const t = setup();
    const done = { id: LinearId.parse("A-20"), done: true };
    const open = { id: LinearId.parse("A-21"), done: false };
    t.one.put("A-1", "Todo", "x", "", { blockedBy: [done, open] });
    t.one.put("A-3", "Todo", "x", "", { blockedBy: [done] });
    t.one.put("A-9", "Todo", "x", "", { blockedBy: [done], blockersComplete: false });
    const res = await t.cli(["card", "list", "--ready", "--json", "--project", "p1"]);
    expect(
      z
        .array(z.object({ id: z.string() }))
        .parse(JSON.parse(res.out))
        .map((c) => c.id),
    ).toEqual(["A-3"]);
  });

  test("without --ready blocked cards stay, in the tracker's order", async () => {
    const t = setup();
    const open = { id: LinearId.parse("A-21"), done: false };
    t.one.put("A-1", "Todo", "x", "", { rank: 9, blockedBy: [open] });
    t.one.put("A-3", "Todo", "x", "", { rank: 1 });
    const res = await t.cli(["card", "list", "--json", "--project", "p1"]);
    // No rank and no open_blockers, in the tracker's order.
    expect(JSON.parse(res.out)).toEqual(
      ["A-1", "A-3", "A-4"].map((id) => ({
        connection: "one",
        id,
        title: id === "A-4" ? "one A-4" : "x",
        state: id === "A-4" ? "In Progress" : "Todo",
        state_id: id === "A-4" ? "one-progress" : "one-todo",
        url: `https://example.test/${id}`,
        milestone: null,
        project: "P",
        created_at: 0,
        kind: null,
        milestone_order: null,
        priority: 0,
        blocks: [],
      })),
    );
  });

  test("without --ready it lists the cards in the four mapped states", async () => {
    const t = setup();
    const res = await t.cli(["card", "list", "--json", "--project", "p1"]);
    expect(idsOf(res.out)).toEqual(["one:A-1", "one:A-3", "one:A-4"]);
  });
});

const BLOCKER = { id: LinearId.parse("A-90"), done: false };

/** Team one with a backlog of three cards: A-30 blocked, A-31 and A-32 in reverse rank order. */
function backlogTeam(backlog = "Backlog") {
  const one = new FakeTracker([
    { id: "one-backlog", name: backlog, type: "backlog" },
    { id: "one-todo", name: "Todo" },
    { id: "one-progress", name: "In Progress" },
    { id: "one-review", name: "In Review" },
    { id: "one-done", name: "Done" },
  ]);
  one.put("A-30", backlog, "blocked", "", { rank: 5, blockedBy: [BLOCKER] });
  one.put("A-31", backlog, "second", "", { rank: 3 });
  one.put("A-32", backlog, "first", "", { rank: 1 });
  one.put("A-33", "Todo", "ready one", "", { rank: 0 });
  one.put("A-34", "Done", "done one");
  return one;
}

describe("devd card list --backlog", () => {
  test("lists every backlog card in the tracker's order, blocked or not", async () => {
    const one = backlogTeam();
    const t = setup(config, { one, two: new FakeTracker([]) });
    const text = await t.cli(["card", "list", "--backlog", "--project", "p1"]);
    expect(text.code).toBe(0);
    expect(text.out).toBe(
      "A-30  Backlog  blocked  unknown\nA-31  Backlog  second  unknown\nA-32  Backlog  first  unknown\n",
    );
    const json = await t.cli(["card", "list", "--backlog", "--json", "--project", "p1"]);
    expect(idsOf(json.out)).toEqual(["one:A-30", "one:A-31", "one:A-32"]);
    expect(JSON.parse(json.out)[0]).toEqual({
      connection: "one",
      id: "A-30",
      title: "blocked",
      state: "Backlog",
      state_id: "one-backlog",
      url: "https://example.test/A-30",
      milestone: null,
      project: "P",
      created_at: 0,
      kind: null,
      milestone_order: null,
      priority: 0,
      blocks: [],
    });
    expect(one.calls.filter((c) => c.op === "cardsInStates")).toEqual([
      { op: "cardsInStates", stateIds: ["one-backlog"] },
      { op: "cardsInStates", stateIds: ["one-backlog"] },
    ]);
  });

  test("the usage text lists --backlog", async () => {
    const t = setup();
    const res = await t.cli(["card"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("--backlog");
  });

  test("prints no cards for an empty backlog", async () => {
    const one = backlogTeam();
    one.cards.clear();
    const t = setup(config, { one, two: new FakeTracker([]) });
    const res = await t.cli(["card", "list", "--backlog", "--project", "p1"]);
    expect([res.code, res.out]).toEqual([0, "no cards\n"]);
  });

  test("no flag and --ready are unchanged and never show the backlog", async () => {
    const t = setup(config, { one: backlogTeam(), two: new FakeTracker([]) });
    const all = await t.cli(["card", "list", "--json", "--project", "p1"]);
    expect(idsOf(all.out)).toEqual(["one:A-33", "one:A-34"]);
    const ready = await t.cli(["card", "list", "--ready", "--json", "--project", "p1"]);
    expect(idsOf(ready.out)).toEqual(["one:A-33"]);
  });

  test("--backlog with --ready is a usage error that names both flags", async () => {
    const one = backlogTeam();
    const t = setup(config, { one, two: new FakeTracker([]) });
    const res = await t.cli(["card", "list", "--backlog", "--ready", "--project", "p1"]);
    expect(res.code).toBe(2);
    // The first line is the error itself; the usage text after it names every flag.
    const [message] = res.err.split("\n");
    expect(message).toContain("--backlog");
    expect(message).toContain("--ready");
    expect(one.calls).toEqual([]);
  });

  test("the backlog state is the configured name, else Backlog", async () => {
    const icebox = {
      ...config,
      connections: {
        ...config.connections,
        one: {
          ...config.connections.one,
          states: { ...config.connections.one.states, backlog: "Icebox" },
        },
      },
    };
    const t = setup(icebox, { one: backlogTeam("Icebox"), two: new FakeTracker([]) });
    const res = await t.cli(["card", "list", "--backlog", "--json", "--project", "p1"]);
    expect(res.code).toBe(0);
    expect(idsOf(res.out)).toEqual(["one:A-30", "one:A-31", "one:A-32"]);
    // The default name does not match a team whose backlog is called Icebox.
    const plain = setup(config, { one: backlogTeam("Icebox"), two: new FakeTracker([]) });
    const miss = await plain.cli(["card", "list", "--backlog", "--project", "p1"]);
    expect(miss.code).toBe(1);
    expect(miss.err).toContain('"Backlog"');
  });

  test("a team without the backlog state exits 1 and names backlog", async () => {
    const t = setup(config, {
      one: new FakeTracker([{ id: "one-todo", name: "Todo" }]),
      two: new FakeTracker([]),
    });
    const res = await t.cli(["card", "list", "--backlog", "--project", "p1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("backlog");
  });
});

describe("devd card: keys", () => {
  test("an unset key variable is refused with a typed error before any request", async () => {
    const t = setup();
    for (const value of [undefined, ""]) {
      const res = await t.cli(["card", "show", "A-1", "--project", "p2"], {
        DEVD_TEST_KEY_TWO: value,
      });
      expect(res.code).toBe(2);
      expect(res.err).toContain("DEVD_TEST_KEY_TWO");
    }
    expect(t.two.calls).toEqual([]);
    expect(t.built).toEqual([]);
    const direct = fakeFactory({ one: t.one, two: t.two });
    const typed = openConnection(config, "p2", { DEVD_TEST_KEY_ONE: MARK_ONE }, direct.factory);
    expect(typed).toEqual({
      ok: false,
      error: { kind: "missing-api-key", connection: "two", env: "DEVD_TEST_KEY_TWO" },
    });
    expect(direct.built).toEqual([]);
  });

  test("a workspace without a key variable cannot be configured as a project", async () => {
    const alpha = {
      connections: {
        "acmeco-alpha": {
          kind: "linear",
          workspace: "acmeco-alpha",
          team: "FV",
          states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
        },
      },
      projects: { alpha: { repo: "/r/example-handle2/alpha", connection: "acmeco-alpha" } },
    };
    const t = setup(alpha);
    const res = await t.cli(["card", "list", "--project", "alpha"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("connections.acmeco-alpha.api_key_env");
    expect(t.built).toEqual([]);
  });

  test("no key reaches the output, the store, or any file under the devd home", async () => {
    const t = setup();
    await t.cli(["card", "show", "A-1", "--project", "p1", "--json"]);
    await t.cli(["card", "comment", "A-1", "note", "--project", "p1"]);
    await t.cli(["card", "move", "A-1", "in_progress", "--project", "p2"]);
    await t.cli(["card", "list", "--ready", "--project", "p2", "--json"]);
    // A tracker error that quotes the key is redacted before it is printed.
    t.one.failWith = { kind: "request-failed", detail: `bad token ${MARK_ONE}` };
    const failed = await t.cli(["card", "show", "A-1", "--project", "p1"]);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("bad token [redacted]");
    // The keys did reach the trackers, so the search below is a real search.
    expect(new Set(t.built.map((b) => b.apiKey))).toEqual(new Set([MARK_ONE, MARK_TWO]));
    for (const text of t.outputs) {
      expect(text).not.toContain(MARK_ONE);
      expect(text).not.toContain(MARK_TWO);
    }
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else files.push(path);
      }
    };
    walk(t.home);
    expect(files).toContain(t.dbPath);
    for (const path of files) {
      const bytes = readFileSync(path, "latin1");
      expect(bytes).not.toContain(MARK_ONE);
      expect(bytes).not.toContain(MARK_TWO);
    }
  });
});

describe("devd card: cache", () => {
  test("cards read through two connections persist as two records across a reopen", async () => {
    const t = setup();
    await t.cli(["card", "show", "A-1", "--project", "p1"]);
    await t.cli(["card", "show", "A-1", "--project", "p2"]);
    expect(
      t
        .cached()
        .map((r) => ({ connection: r.connection, id: String(r.linear_id), title: r.title })),
    ).toEqual([
      { connection: "one", id: "A-1", title: "one A-1" },
      { connection: "two", id: "A-1", title: "two A-1" },
    ]);
  });

  test("Linear wins: a cached Todo shows and persists as In Progress after show", async () => {
    const t = setup();
    const seed = Store.open(t.dbPath, new FakeClock());
    if (!seed.ok) throw new Error(seed.error.kind);
    seed.value.upsertTrackerCard({
      connection: "one",
      linear_id: LinearId.parse("A-1"),
      title: "one A-1",
      state_id: "one-todo",
      state_name: "Todo",
      url: "https://example.test/A-1",
      refreshed_at: 0,
    });
    seed.value.close();
    t.one.put("A-1", "In Progress", "one A-1");
    const res = await t.cli(["card", "show", "A-1", "--project", "p1", "--json"]);
    expect(cardOf(res.out)).toMatchObject({ state: "In Progress", state_id: "one-progress" });
    expect(t.cached()).toEqual([
      {
        connection: "one",
        linear_id: LinearId.parse("A-1"),
        title: "one A-1",
        state_id: "one-progress",
        state_name: "In Progress",
        url: "https://example.test/A-1",
        refreshed_at: 1_000,
        item: JSON.stringify({
          id: "A-1",
          project: "P",
          projectId: null,
          milestone: null,
          milestoneId: null,
          labels: [],
        }),
      },
    ]);
  });

  test("a card changed in Linear shows the new state on the next show", async () => {
    const t = setup();
    const before = await t.cli(["card", "show", "A-1", "--project", "p1", "--json"]);
    expect(cardOf(before.out).state).toBe("Todo");
    t.one.put("A-1", "In Review", "one A-1 renamed");
    const after = await t.cli(["card", "show", "A-1", "--project", "p1", "--json"]);
    expect(cardOf(after.out)).toMatchObject({ state: "In Review", title: "one A-1 renamed" });
  });
});

describe("devd card show --body", () => {
  const DESCRIPTION = "Line one.\n\n## Acceptance criteria\nC1 | kind: unit | assert: A.";

  /** A fake tracker whose A-1 holds the description, and a cached A-1 with a stale title. */
  function withStaleCache() {
    const t = setup();
    t.one.put("A-1", "Todo", "one A-1", DESCRIPTION);
    const seed = Store.open(t.dbPath, new FakeClock());
    if (!seed.ok) throw new Error(seed.error.kind);
    seed.value.upsertTrackerCard({
      connection: "one",
      linear_id: LinearId.parse("A-1"),
      title: "stale title",
      state_id: "one-todo",
      state_name: "Todo",
      url: "https://example.test/A-1",
      refreshed_at: 0,
    });
    seed.value.close();
    return t;
  }

  const cachedTitle = (t: ReturnType<typeof setup>) =>
    t.cached().find((r) => String(r.linear_id) === "A-1")?.title;

  test("text: the card line, a blank line, then the description exactly", async () => {
    const t = withStaleCache();
    const res = await t.cli(["card", "show", "A-1", "--project", "p1", "--body"]);
    expect(res.code).toBe(0);
    const [line, ...rest] = res.out.split("\n\n");
    expect(line).toBe("A-1  Todo  one A-1  project: P  milestone: none");
    expect(rest.join("\n\n")).toBe(DESCRIPTION);
    expect(t.one.calls.filter((c) => c.op === "card")).toHaveLength(1);
    expect(cachedTitle(t)).toBe("one A-1");
  });

  test("text: an empty description prints nothing after the blank line", async () => {
    const t = setup();
    const res = await t.cli(["card", "show", "A-1", "--project", "p1", "--body"]);
    expect(res.out).toBe("A-1  Todo  one A-1  project: P  milestone: none\n\n");
  });

  test("json: the usual object plus the description", async () => {
    const t = withStaleCache();
    const res = await t.cli(["card", "show", "A-1", "--project", "p1", "--body", "--json"]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out)).toEqual({
      connection: "one",
      id: "A-1",
      title: "one A-1",
      state: "Todo",
      state_id: "one-todo",
      url: "https://example.test/A-1",
      milestone: null,
      project: "P",
      created_at: 0,
      kind: null,
      milestone_order: null,
      priority: 0,
      blocks: [],
      description: DESCRIPTION,
      comments: [],
    });
    expect(t.one.calls.filter((c) => c.op === "card")).toHaveLength(1);
    expect(cachedTitle(t)).toBe("one A-1");
  });

  test("text: the card comments follow the description, so a marker comment can be read back", async () => {
    const t = withStaleCache();
    await t.cli(["card", "comment", "A-1", "tick: ended-again resume", "--project", "p1"]);
    const res = await t.cli(["card", "show", "A-1", "--project", "p1", "--body"]);
    expect(res.out).toContain("tick: ended-again resume");
    expect(res.out.startsWith("A-1  Todo  one A-1  project: P  milestone: none\n\nLine one.")).toBe(
      true,
    );
  });

  test("without --body the JSON has no description key", async () => {
    const t = withStaleCache();
    const res = await t.cli(["card", "show", "A-1", "--project", "p1", "--json"]);
    expect(Object.keys(JSON.parse(res.out))).not.toContain("description");
    const text = await t.cli(["card", "show", "A-1", "--project", "p1"]);
    expect(text.out).toBe("A-1  Todo  one A-1  project: P  milestone: none\n");
  });

  test("--body on list and move is a usage error", async () => {
    const t = setup();
    for (const argv of [
      ["card", "list", "--body", "--project", "p1"],
      ["card", "move", "A-1", "ready", "--body", "--project", "p1"],
    ]) {
      expect({ argv, code: (await t.cli(argv)).code }).toEqual({ argv, code: 2 });
    }
  });
});

describe("devd card: usage", () => {
  test("bad input exits 2 without building a tracker", async () => {
    const t = setup();
    for (const argv of [
      ["card"],
      ["card", "frob"],
      ["card", "show", "--project", "p1"],
      ["card", "show", "not-an-id", "--project", "p1"],
      ["card", "move", "A-1", "shipped", "--project", "p1"],
      ["card", "comment", "A-1", "--project", "p1"],
      ["card", "show", "A-1", "--project", "nope"],
      ["card", "show", "A-1"],
      ["card", "list", "--redy", "--project", "p1"],
    ]) {
      expect({ argv, code: (await t.cli(argv)).code }).toEqual({ argv, code: 2 });
    }
    expect(t.built).toEqual([]);
  });

  test("the only project with a connection is selected without --project", async () => {
    const t = setup({ ...config, projects: { p2: config.projects.p2 } });
    const res = await t.cli(["card", "show", "A-1", "--json"]);
    expect(cardOf(res.out).connection).toBe("two");
  });

  test("text output names the card, its state and its title", async () => {
    const t = setup();
    const res = await t.cli(["card", "show", "A-4", "--project", "p1"]);
    expect(res).toMatchObject({
      code: 0,
      out: "A-4  In Progress  one A-4  project: P  milestone: none\n",
      err: "",
    });
  });
});

describe("devd card create", () => {
  const BODY = "## Goal\nx";

  function file(t: { home: string }, name: string, text: string) {
    const path = join(t.home, name);
    writeFileSync(path, text);
    return path;
  }

  test("files a backlog card on one connection, caches it and does not move it", async () => {
    const t = setup();
    const body = file(t, "b.md", BODY);
    const res = await t.cli([
      "card",
      "create",
      "Fix the thing",
      "--body-file",
      body,
      "--project",
      "p1",
      "--type",
      "bug",
      "--priority",
      "high",
    ]);
    expect(res).toMatchObject({
      code: 0,
      out: "FAKE-100  Backlog  Fix the thing\nthe card has no milestone: the project has none\n",
      err: "",
    });
    expect(t.one.calls.filter((c) => c.op === "createCard")).toEqual([
      {
        op: "createCard",
        title: "Fix the thing",
        description: BODY,
        project: "p1",
        milestone: null,
        kind: "bug",
        priority: "high",
      },
    ]);
    expect(t.two.calls).toEqual([]);
    expect(t.cached().find((c) => c.linear_id === "FAKE-100")).toMatchObject({
      title: "Fix the thing",
      state_name: "Backlog",
    });
  });

  test("--json prints the card", async () => {
    const t = setup();
    const body = file(t, "b.md", BODY);
    const res = await t.cli([
      "card",
      "create",
      "T",
      "--body-file",
      body,
      "--project",
      "p1",
      "--type",
      "feature",
      "--priority",
      "low",
      "--json",
    ]);
    expect(res.code).toBe(0);
    expect(cardOf(res.out)).toMatchObject({ id: "FAKE-100", state: "Backlog", title: "T" });
  });

  test("usage errors exit 2 and make no tracker call", async () => {
    const t = setup();
    const good = file(t, "good.md", BODY);
    const empty = file(t, "empty.md", "");
    const blank = file(t, "blank.md", " \n\t\n");
    const dir = join(t.home, "adir");
    mkdirSync(dir);
    const missing = join(t.home, "missing.md");
    const p = ["--project", "p1", "--type", "bug", "--priority", "high"];
    for (const argv of [
      ["card", "create", "--body-file", good, ...p],
      ["card", "create", "", "--body-file", good, ...p],
      ["card", "create", "x".repeat(201), "--body-file", good, ...p],
      ["card", "create", "a\nb", "--body-file", good, ...p],
      ["card", "create", "T", ...p],
    ]) {
      expect({ argv, code: (await t.cli(argv)).code }).toEqual({ argv, code: 2 });
    }
    for (const path of [missing, dir, empty, blank]) {
      const res = await t.cli(["card", "create", "T", "--body-file", path, ...p]);
      expect(res.code).toBe(2);
      expect(res.err).toContain(path);
    }
    expect(t.one.calls).toEqual([]);
    expect(t.two.calls).toEqual([]);
  });

  test("a card without a type or a priority is refused before the body file is read", async () => {
    const t = setup();
    const gone = ["card", "create", "Fix it", "--body-file", "/no/such/file", "--project", "p1"];
    const noType = await t.cli([...gone, "--priority", "high"]);
    expect(noType.code).toBe(2);
    expect(noType.err).toContain("a card needs a type: give --type bug or --type feature");
    expect(noType.err).not.toContain("cannot read it");
    const noPriority = await t.cli([...gone, "--type", "bug"]);
    expect(noPriority.code).toBe(2);
    expect(noPriority.err).toContain(
      "a card needs a priority: give --priority urgent, high, medium or low",
    );
    expect(noPriority.err).not.toContain("cannot read it");
    const neither = await t.cli(gone);
    expect(neither.code).toBe(2);
    expect(neither.err).toContain("a card needs a type");
    expect(neither.err).not.toContain("a card needs a priority");
    expect(neither.err).not.toContain("cannot read it");
    const body = file(t, "b.md", BODY);
    const ok = ["card", "create", "Fix it", "--body-file", body, "--project", "p1"];
    for (const flags of [
      ["--type", "bug", "--priority", "none"],
      ["--type", "bug", "--priority", "highest"],
      ["--type", "chore", "--priority", "high"],
    ]) {
      expect((await t.cli([...ok, ...flags])).code).toBe(2);
    }
    expect(t.one.calls).toEqual([]);
    expect(t.two.calls).toEqual([]);
  });

  test("a failing tracker exits 1 and prints no card", async () => {
    const t = setup();
    t.one.failOps.add("createCard");
    const body = file(t, "b.md", BODY);
    const res = await t.cli([
      "card",
      "create",
      "T",
      "--body-file",
      body,
      "--project",
      "p1",
      "--type",
      "bug",
      "--priority",
      "high",
    ]);
    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain("the fake tracker is down");
  });

  test("the usage lists create", async () => {
    const t = setup();
    expect((await t.cli(["card"])).err).toContain("create <title>");
  });
});

/**
 * Resolves or rejects as `p` does; rejects with "<name> did not settle" when `p` is still
 * pending after 1000 event-loop turns. In-process work needs no timer to make progress.
 */
async function withDeadline<T>(name: string, p: Promise<T>): Promise<T> {
  let settled = false;
  p.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (let i = 0; i < 1000 && !settled; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (!settled) throw new Error(`${name} did not settle`);
  return p;
}

describe("devd card comment --closeout", () => {
  const closeout = (t: ReturnType<typeof setup>) =>
    t.cli(["card", "comment", "A-1", "x", "--closeout", "--project", "p1"]);

  // A closeout reads its key from linear.key_file alone.
  function keyed() {
    const keyFile = join(tempDir(), "linear.key");
    writeFileSync(keyFile, `${MARK_ONE}\n`);
    return setup({ ...config, linear: { key_file: keyFile } });
  }

  function store(t: ReturnType<typeof setup>) {
    const s = Store.open(t.dbPath, new FakeClock());
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  }
  function land(t: ReturnType<typeof setup>) {
    const s = store(t);
    s.appendEvent("card.landed", { card: "personal_A-1", connection: "one" });
    s.close();
  }
  function kinds(t: ReturnType<typeof setup>) {
    const s = store(t);
    try {
      return s
        .cardEvents("personal_A-1")
        .map((e) => e.kind)
        .filter((k) => k.startsWith("card.closeout"));
    } finally {
      s.close();
    }
  }

  test("posts once for a landed card; a second call posts nothing", async () => {
    const t = keyed();
    land(t);
    expect((await closeout(t)).code).toBe(0);
    const again = await closeout(t);
    expect(again.code).toBe(0);
    expect(again.out).toContain("already has a closeout");
    expect(t.one.comments).toEqual([{ id: "A-1", body: "x" }]);
    expect(kinds(t)).toEqual(["card.closeout", "card.closeout-posted"]);
  });

  test("a second landing takes its own closeout; the closeout of the first does not count", async () => {
    const t = keyed();
    land(t);
    expect((await closeout(t)).out).toContain("commented on A-1");
    land(t);
    const second = await closeout(t);
    expect(second.code).toBe(0);
    expect(second.out).toContain("commented on A-1");
    expect((await closeout(t)).out).toContain("already has a closeout");
    expect(t.one.comments).toHaveLength(2);
    expect(kinds(t)).toEqual([
      "card.closeout",
      "card.closeout-posted",
      "card.closeout",
      "card.closeout-posted",
    ]);
  });

  test("a claim the tracker lacks prints the repair hint and posts nothing", async () => {
    const t = keyed();
    land(t);
    const s = store(t);
    s.claimCloseout("personal_A-1", "one", "x");
    s.close();
    const res = await closeout(t);
    expect(res.code).toBe(0);
    expect(res.out).toContain("already has a closeout");
    expect(res.out).toContain("tracker does not show its text");
    expect(t.one.comments).toEqual([]);
    t.one.comments.push({ id: "A-1", body: "x" });
    const present = await closeout(t);
    expect(present.out).toBe("A-1 already has a closeout; nothing posted\n");
  });

  test("a card that has not landed exits 1, posts nothing and appends no event", async () => {
    const t = keyed();
    const res = await closeout(t);
    expect(res.code).toBe(1);
    expect(res.err).toContain("has not landed");
    expect(t.one.comments).toEqual([]);
    expect(kinds(t)).toEqual([]);
  });

  test("a landing on another connection does not count", async () => {
    const t = keyed();
    const s = store(t);
    s.appendEvent("card.landed", { card: "acme-ai_A-1", connection: "two" });
    s.close();
    expect((await closeout(t)).code).toBe(1);
    expect(t.one.comments).toEqual([]);
  });

  test("a failed tracker call releases the claim, and a retry posts once", async () => {
    const t = keyed();
    land(t);
    t.one.failOps.add("comment");
    const failed = await closeout(t);
    expect(failed.code).not.toBe(0);
    expect(kinds(t)).toEqual(["card.closeout", "card.closeout-failed"]);
    t.one.failOps.delete("comment");
    expect((await closeout(t)).code).toBe(0);
    expect(t.one.comments).toEqual([{ id: "A-1", body: "x" }]);
    expect((await closeout(t)).out).toContain("already has a closeout");
    expect(t.one.comments.length).toBe(1);
  });

  test("a second call while the first post is pending posts nothing", async () => {
    const t = keyed();
    land(t);
    let release = () => {};
    t.one.commentGate = new Promise<void>((r) => {
      release = r;
    });
    const first = closeout(t);
    let secondRun: ReturnType<typeof closeout> | null = null;
    try {
      // A first call that ends without posting ends the wait, and the assertion names it.
      await withDeadline("first post", Promise.race([t.one.waitForCalls("comment", 1), first]));
      expect(t.one.calls.some((c) => c.op === "comment")).toBe(true);
      secondRun = closeout(t);
      // A second call that reaches the tracker ends the wait too; the gate opens below.
      await withDeadline(
        "second call",
        Promise.race([secondRun, t.one.waitForCalls("comment", 2)]),
      );
      release();
      const second = await secondRun;
      expect(second.code).toBe(0);
      expect(second.out).toContain("already has a closeout");
    } finally {
      release();
      await Promise.allSettled([first, secondRun]);
    }
    expect((await first).code).toBe(0);
    expect(t.one.comments.length).toBe(1);
    expect(kinds(t)).toEqual(["card.closeout", "card.closeout-posted"]);
  });

  test("without --closeout the command posts every time and appends no event", async () => {
    const t = setup();
    land(t);
    await t.cli(["card", "comment", "A-1", "x", "--project", "p1"]);
    await t.cli(["card", "comment", "A-1", "x", "--project", "p1"]);
    expect(t.one.comments.length).toBe(2);
    expect(kinds(t)).toEqual([]);
  });
});

describe("devd card show: why a card is not started", () => {
  function skip(
    t: ReturnType<typeof setup>,
    clock: FakeClock,
    project: string,
    card: string,
    reason: string,
  ) {
    const opened = Store.open(t.dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      opened.value.appendEvent("tick.not-started", { project, card, reason });
    } finally {
      opened.value.close();
    }
  }
  test("the newest event of this project is shown, in text and in json", async () => {
    const t = setup();
    const clock = new FakeClock(1_800_000_000_000);
    skip(t, clock, "p1", "A-1", "review");
    clock.advance(1000);
    skip(t, clock, "p1", "A-1", "slots");
    clock.advance(1000);
    skip(t, clock, "p2", "A-1", "engineer");
    const at = new Date(1_800_000_001_000).toISOString();
    const text = await t.cli(["card", "show", "A-1", "--project", "p1"]);
    expect(text.out).toContain(`not started: slots (last skip at ${at})`);
    const json = await t.cli(["card", "show", "A-1", "--project", "p1", "--json"]);
    expect(JSON.parse(json.out).not_started).toEqual({ reason: "slots", at });
  });

  test("no event, another state and --body leave the output as it was", async () => {
    const t = setup();
    const clock = new FakeClock(1_800_000_000_000);
    const before = await t.cli(["card", "show", "A-1", "--project", "p1"]);
    const beforeJson = await t.cli(["card", "show", "A-1", "--project", "p1", "--json"]);
    expect(beforeJson.out).not.toContain("not_started");
    const body = await t.cli(["card", "show", "A-1", "--project", "p1", "--body"]);
    const bodyJson = await t.cli(["card", "show", "A-1", "--project", "p1", "--body", "--json"]);
    const other = await t.cli(["card", "show", "A-4", "--project", "p1"]);
    const otherJson = await t.cli(["card", "show", "A-4", "--project", "p1", "--json"]);
    skip(t, clock, "p1", "A-1", "slots");
    skip(t, clock, "p1", "A-4", "slots");
    expect(other.out).toBe("A-4  In Progress  one A-4  project: P  milestone: none\n");
    expect(await t.cli(["card", "show", "A-4", "--project", "p1"])).toEqual(other);
    expect(await t.cli(["card", "show", "A-4", "--project", "p1", "--json"])).toEqual(otherJson);
    expect(otherJson.out).not.toContain("not_started");
    expect(await t.cli(["card", "show", "A-1", "--project", "p1", "--body"])).toEqual(body);
    expect(await t.cli(["card", "show", "A-1", "--project", "p1", "--body", "--json"])).toEqual(
      bodyJson,
    );
    expect(before.out).toBe("A-1  Todo  one A-1  project: P  milestone: none\n");
  });
});

test("Done requires a holding verdict or a reasoned current-landing override", async () => {
  const t = setup();
  // Open through the real CLI first, then seed its landing without any verdict.
  await t.cli(["card", "show", "A-1", "--project", "p1"]);
  const db = Store.open(t.dbPath, new FakeClock(1000));
  if (!db.ok) throw new Error(db.error.kind);
  const commit = "a".repeat(40);
  db.value.recordLanding(CardId.parse("personal_A-1"), commit);
  db.value.close();
  const refused = await t.cli(["card", "move", "A-1", "done", "--project", "p1"]);
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("no PASS");
  expect(t.one.calls.filter((c) => c.op === "setState")).toEqual([]);
  for (const args of [
    ["done", "--override"],
    ["todo", "--override", "--reason", "r"],
  ]) {
    const invalid = await t.cli(["card", "move", "A-1", ...args, "--project", "p1"]);
    expect(invalid.code).not.toBe(0);
  }
  expect(t.one.calls.filter((c) => c.op === "setState")).toEqual([]);
  const decided = await t.cli([
    "card",
    "move",
    "A-1",
    "done",
    "--override",
    "--reason",
    "r",
    "--project",
    "p1",
  ]);
  expect(decided.code).toBe(0);
  const read = Store.open(t.dbPath, new FakeClock(1000));
  if (!read.ok) throw new Error(read.error.kind);
  try {
    expect(read.value.eventsOfKind("card.override").map((e) => e.data)).toEqual([
      {
        card: "personal_A-1",
        connection: "one",
        landing: commit,
        action: "done",
        reason: "r",
        actor: "cli",
      },
    ]);
    expect(read.value.eventsOfKind("card.moved").map((e) => e.data)).toEqual([
      {
        card: "personal_A-1",
        state: "done",
        connection: "one",
        from: "todo",
        actor: "cli",
        cause: "card move",
      },
    ]);
    expect(read.value.getPmvVerdict("personal_A-1", commit)).toBeNull();
  } finally {
    read.value.close();
  }
});
