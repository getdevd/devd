/** A devd project with a tracker project reads and writes only the cards of that project. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, type Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { activeParks } from "../../../src/tick/park.ts";
import { openConnection, readOpenCards } from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
// One workspace per project, so the projects do not overlap; each reads the one fake tracker.
const names = ["p", "byid", "plain", "both", "onlyr"];
const base = { repo: "o/one", teams: ["A", "B", "R"] };
const conn = (name: string) => ({ connection: `c-${name}` });
const config = {
  connections: Object.fromEntries(
    names.map((n) => [`c-${n}`, { ...connection, workspace: `w-${n}` }]),
  ),
  projects: {
    p: { ...base, ...conn("p"), tracker_project: "P" },
    byid: { ...base, ...conn("byid"), tracker_project: "pid-P" },
    plain: { ...base, ...conn("plain") },
    both: { ...base, ...conn("both"), tracker_project: "P", card_project: "R" },
    onlyr: { ...base, ...conn("onlyr"), card_project: "R" },
  },
};

const IN_P = { projectId: "pid-P", projectName: "P", project: "P" };
const IN_Q = { projectId: "pid-Q", projectName: "Q", project: "Q" };
const IN_R = { projectId: "pid-R", projectName: "R", project: "R" };

function setup() {
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo", type: "unstarted" },
    { id: "doing", name: "In Progress", type: "started" },
    { id: "review", name: "In Review", type: "started" },
    { id: "done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "Todo", "p todo 1", "", { ...IN_P });
  fake.put("A-2", "Todo", "p todo 2", "", { ...IN_P });
  fake.put("A-3", "Backlog", "p back 1", "", { ...IN_P });
  fake.put("A-4", "Backlog", "p back 2", "", { ...IN_P });
  fake.put("B-1", "Todo", "q todo 1", "", { ...IN_Q });
  fake.put("B-2", "Todo", "q todo 2", "", { ...IN_Q });
  fake.put("B-3", "Backlog", "q back 1", "", { ...IN_Q });
  fake.put("B-4", "Backlog", "q back 2", "", { ...IN_Q });
  fake.put("A-5", "Todo", "no project todo", "", { projectId: null, project: null });
  fake.put("A-6", "Backlog", "no project back", "", { projectId: null, project: null });
  fake.put("R-1", "Todo", "r todo", "", { ...IN_R });
  // A Todo card of P that an open card of Q blocks.
  fake.put("A-7", "Todo", "blocked by q", "", { ...IN_P, blockedByCards: ["B-1"] });
  fake.projectList = [
    { id: "pid-P", name: "P", url: "u" },
    { id: "pid-Q", name: "Q", url: "u" },
    { id: "pid-R", name: "R", url: "u" },
  ];
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(5_000);
  const { factory } = fakeFactory(Object.fromEntries(names.map((n) => [`c-${n}`, fake])));
  const dbPath = join(home, ".devd", "devd.db");
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY: "sekret", ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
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
    const code = await main(argv, deps);
    return { code, out, err };
  }
  function withStore<T>(run: (store: Store) => T): T {
    const store = Store.open(dbPath, clock);
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return run(store.value);
    } finally {
      store.value.close();
    }
  }
  function engineer(card: string, project: string) {
    withStore((s) =>
      s.insertSession({
        session_id: `s-${card}`,
        name: `eng:${card}`,
        role: "engineer",
        card_id: `w-${project}_${card}`,
        project,
        machine: "m",
        runtime: "claude",
        handle: `s-${card}`,
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
  }
  const raw = async (project: string, ...flags: string[]): Promise<unknown> => {
    const r = await cli(["card", "list", ...flags, "--json", "--project", project]);
    expect(r.code).toBe(0);
    return JSON.parse(r.out);
  };
  /** A project with a set: the cards and the ids that only the set kept out. */
  const listed = async (project: string, ...flags: string[]) => {
    const got = await raw(project, ...flags);
    // A plain array has dropped nothing: the checks on `outside_dropped` then fail by value.
    return Array.isArray(got)
      ? Listed.parse({ cards: got, outside_dropped: [] })
      : Listed.parse(got);
  };
  /** A project with no set: a plain array of cards. */
  const plain = async (project: string, ...flags: string[]) =>
    Cards.parse(await raw(project, ...flags));
  const ids = (cards: readonly { id: string }[]): string[] => cards.map((c) => c.id).sort();
  const writeCalls = () =>
    fake.calls.filter((c) =>
      ["comment", "setState", "setPriority", "addBlocks", "removeBlocks", "updateCard"].includes(
        c.op,
      ),
    );
  return { fake, cli, listed, plain, ids, engineer, withStore, writeCalls, home };
}

const parsedConfig = (_name: string): Config => Config.parse(config);

const Cards = z.array(z.looseObject({ id: z.string() }));
const Listed = z.object({ cards: Cards, outside_dropped: z.array(z.string()) });

describe("reads of a project with a tracker project", () => {
  for (const name of ["p", "byid"]) {
    test(`project ${name}: ready, open and backlog hold only the cards of P`, async () => {
      const t = setup();
      const ready = await t.listed(name, "--ready");
      expect(t.ids(ready.cards)).toEqual(["A-1", "A-2"]);
      expect(ready.outside_dropped.sort()).toEqual(["A-5", "B-1", "B-2", "R-1"]);
      const open = await t.listed(name);
      expect(t.ids(open.cards)).toEqual(["A-1", "A-2", "A-7"]);
      expect(open.outside_dropped.sort()).toEqual(["A-5", "B-1", "B-2", "R-1"]);
      const backlog = await t.listed(name, "--backlog");
      expect(t.ids(backlog.cards)).toEqual(["A-3", "A-4"]);
      expect(backlog.outside_dropped.sort()).toEqual(["A-6", "B-3", "B-4"]);
    });
  }

  test("outside_dropped holds only the cards that pass --milestone too", async () => {
    const t = setup();
    const none = await t.listed("p", "--ready", "--milestone", "no such milestone");
    expect(none.cards).toEqual([]);
    expect(none.outside_dropped).toEqual([]);
  });

  test("a card of P blocked by a card of Q is blocked by that id", async () => {
    const t = setup();
    const open = openConnection(
      parsedConfig("p"),
      "p",
      { DEVD_TEST_KEY: "k" },
      fakeFactory({ "c-p": t.fake }).factory,
    );
    if (!open.ok) throw new Error(open.error.kind);
    const store = Store.open(join(t.home, ".devd", "devd.db"), new FakeClock(5_000));
    if (!store.ok) throw new Error(store.error.kind);
    const read = await readOpenCards(
      { store: store.value, clock: new FakeClock(5_000) },
      open.value,
    );
    store.value.close();
    if (!read.ok) throw new Error(read.error.kind);
    expect(read.value.graph.find((n) => n.id === "A-7")?.blockers).toEqual([LinearId.parse("B-1")]);
    expect(read.value.graph.map((n) => String(n.id))).toContain("B-1");
    expect(read.value.inState("Todo").map(String)).not.toContain("B-1");
    const ready = await t.listed("p", "--ready");
    expect(t.ids(ready.cards)).not.toContain("A-7");
    expect(t.ids(ready.cards)).not.toContain("B-1");
  });

  test("a project with no set lists as before, with a plain array", async () => {
    const t = setup();
    const ready = await t.plain("plain", "--ready");
    expect(t.ids(ready)).toEqual(["A-1", "A-2", "A-5", "B-1", "B-2", "R-1"]);
    expect(t.ids(await t.plain("plain", "--backlog"))).toEqual(["A-3", "A-4", "A-6", "B-3", "B-4"]);
  });

  test("card_project joins the set; alone it is the set", async () => {
    const t = setup();
    const both = await t.listed("both", "--ready");
    expect(t.ids(both.cards)).toEqual(["A-1", "A-2", "R-1"]);
    const only = await t.listed("onlyr", "--ready");
    expect(t.ids(only.cards)).toEqual(["R-1"]);
  });

  test("--tracker-project is refused outside the set and works inside it", async () => {
    const t = setup();
    const outside = await t.cli(["card", "list", "--tracker-project", "Q", "--project", "p"]);
    expect(outside.code).not.toBe(0);
    expect(outside.err).toContain('"Q"');
    expect(outside.err).toContain('"P"');
    const inside = await t.cli(["card", "list", "--tracker-project", "P", "--project", "p"]);
    expect(inside.code).toBe(0);
    expect(inside.out).toContain("A-1");
    expect(inside.out).not.toContain("B-1");
    const free = await t.cli(["card", "list", "--tracker-project", "Q", "--project", "plain"]);
    expect(free.code).toBe(0);
    expect(free.out).toContain("B-1");
  });
});

describe("writes of a project with a tracker project", () => {
  const TL = { DEVD_ROLE: "em" };
  const refused = (r: { code: number; err: string }, card: string) => {
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(card);
    expect(r.err).toContain("Q");
    expect(r.err).toContain("P");
  };

  test("a card of Q is refused by every write and nothing is written", async () => {
    const t = setup();
    const body = join(t.home, "b.md");
    writeFileSync(body, "## Goal\nx");
    const runs = [
      ["card", "comment", "B-1", "x", "--project", "p"],
      ["card", "edit", "B-1", "--body-file", body, "--project", "p"],
      ["card", "move", "B-1", "done", "--override", "--reason", "r", "--project", "p"],
      ["card", "move", "B-1", "todo", "--project", "p"],
      ["card", "move", "B-1", "in_progress", "--project", "p"],
      ["card", "set-milestone", "B-1", "--clear", "--project", "p"],
      ["card", "priority", "B-1", "high", "--project", "p"],
      ["card", "block", "B-1", "--blocks", "A-1", "--project", "p"],
      ["card", "block", "A-1", "--blocks", "B-1", "--project", "p"],
      ["card", "unblock", "B-1", "--blocks", "A-1", "--project", "p"],
      ["card", "park", "B-1", "--reason", "r", "--project", "p"],
      ["pmv", "waive", "--card", "B-1", "--criterion", "1", "--reason", "x", "--project", "p"],
    ];
    for (const run of runs) {
      t.fake.calls.length = 0;
      const r = await t.cli(run, TL);
      refused(r, "B-1");
      expect(t.writeCalls()).toEqual([]);
    }
    expect(t.withStore((s) => activeParks(s, "p").size)).toBe(0);
  });

  test("a card of P is written as before, and a park is stored", async () => {
    const t = setup();
    expect((await t.cli(["card", "comment", "A-1", "x", "--project", "p"], TL)).code).toBe(0);
    expect((await t.cli(["card", "priority", "A-1", "high", "--project", "p"], TL)).code).toBe(0);
    expect(
      (await t.cli(["card", "block", "A-1", "--blocks", "A-2", "--project", "p"], TL)).code,
    ).toBe(0);
    const parked = await t.cli(["card", "park", "A-1", "--reason", "r", "--project", "p"], TL);
    expect(parked.code).toBe(0);
  });

  test("card_project alone: comment, priority, block and unblock on its cards work", async () => {
    const t = setup();
    t.fake.put("R-2", "Todo", "r two", "", { ...IN_R });
    const p = ["--project", "onlyr"];
    expect((await t.cli(["card", "comment", "R-1", "x", ...p], TL)).code).toBe(0);
    expect((await t.cli(["card", "priority", "R-1", "high", ...p], TL)).code).toBe(0);
    expect((await t.cli(["card", "block", "R-1", "--blocks", "R-2", ...p], TL)).code).toBe(0);
    expect((await t.cli(["card", "unblock", "R-1", "--blocks", "R-2", ...p], TL)).code).toBe(0);
    const other = await t.cli(["card", "comment", "A-1", "x", ...p], TL);
    expect(other.code).not.toBe(0);
  });

  test("a project with no set keeps its present checks", async () => {
    const t = setup();
    expect((await t.cli(["card", "comment", "B-1", "x", "--project", "plain"], TL)).code).toBe(0);
    const prio = await t.cli(["card", "priority", "B-1", "high", "--project", "plain"], TL);
    expect(prio.code).not.toBe(0);
    expect(prio.err).toContain("tracker_project");
  });

  test("a card of Q that an Engineer session of the project holds still works", async () => {
    const t = setup();
    t.engineer("B-1", "p");
    expect((await t.cli(["card", "comment", "B-1", "x", "--project", "p"], TL)).code).toBe(0);
    expect((await t.cli(["card", "move", "B-1", "in_progress", "--project", "p"], TL)).code).toBe(
      0,
    );
    // Only a comment and a move use it: a priority change and a park still need membership.
    refused(await t.cli(["card", "priority", "B-1", "high", "--project", "p"], TL), "B-1");
    refused(await t.cli(["card", "park", "B-1", "--reason", "r", "--project", "p"], TL), "B-1");
    // The same card of another project's session does not count.
    t.engineer("B-2", "plain");
    refused(await t.cli(["card", "comment", "B-2", "x", "--project", "p"], TL), "B-2");
  });
});
