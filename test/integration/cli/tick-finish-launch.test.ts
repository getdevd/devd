import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import {
  conn,
  ONE,
  ok0,
  refusal,
  STATES,
  seq,
  uuid,
  WORKERS,
  world,
} from "../../helpers/tick-finish-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

describe("devd tick, no groomer", () => {
  const ONE_SLOT = { ...ONE, machines: { hq: { slots: 1 }, w1: { ...WORKERS.w1, slots: 1 } } };
  const TWO_SLOTS = { ...ONE, machines: { hq: { slots: 1 }, w1: { ...WORKERS.w1, slots: 2 } } };
  const backlog = (w: ReturnType<typeof world>, ...cards: string[]) => {
    for (const c of cards) w.fake.put(c, "Backlog", "t", `body of ${c}`);
  };

  test("two free slots, one ready card and one backlog card: one engineer, no groomer", async () => {
    const w = world(TWO_SLOTS);
    w.fake.put("R-1", "Todo");
    backlog(w, "B-1");
    await w.tick();
    expect(w.spawns.map((s) => s.argv)).toEqual([
      ["spawn", "engineer", "--card", "R-1", "--project", "p", "--no-hq"],
    ]);
    expect(w.spawns.some((s) => s.argv.includes("groomer"))).toBe(false);
  });

  test("one free slot and only a backlog card: nothing is spawned", async () => {
    const w = world(ONE_SLOT);
    backlog(w, "B-1");
    await w.tick();
    expect(w.spawns).toEqual([]);
  });
});

describe("devd tick, auto launch stop", () => {
  const STOPPED = "devd tick: auto-launch stopped after two failed launches:";
  const BOOM = { exitCode: 1, stdout: "", stderr: "devd spawn: boom\n" };
  const throws = { tick: { seams: { spawn: async () => Promise.reject(new Error("crashed")) } } };
  const tls = (w: ReturnType<typeof world>, project = "p") =>
    w.db((s) => s.messagesOf([`tl:${project}`]).map((m) => m.text));
  const stops = (w: ReturnType<typeof world>) => w.events("tick.launch-stop").map((e) => e.project);
  const stopLines = (w: ReturnType<typeof world>) => tls(w).filter((t) => t.startsWith(STOPPED));
  /** Adds an Engineer session row for `project`, started `ms` after now. */
  const engineerAfter = (w: ReturnType<typeof world>, project: string, ms: number) =>
    w.db((s) =>
      insertOpen(s, {
        session_id: uuid(),
        name: `eng:Z-${seq}`,
        role: "engineer",
        card_id: `Z-${seq}`,
        project,
        machine: "w1",
        runtime: "fake",
        handle: "h",
        cwd: "/w1",
        status: "running",
        started_at: w.clock.now() + ms,
      }),
    );
  const ready = (w: ReturnType<typeof world>) => {
    w.fake.put("A-1", "Todo");
    w.fake.put("A-2", "Todo");
  };

  test("two failures in a row, one exit and one throw, stop auto-launch once", async () => {
    const w = world();
    ready(w);
    w.answer(() => BOOM);
    await w.tick();
    expect(stops(w)).toEqual([]);
    await w.tick(throws);
    expect(stops(w)).toEqual(["p"]);
    expect(stopLines(w)).toHaveLength(1);
    expect(stopLines(w)[0]).toContain("crashed");
    const before = tls(w);
    const spawns = w.spawns.length;
    await w.tick();
    expect(w.spawns).toHaveLength(spawns);
    expect(stops(w)).toEqual(["p"]);
    expect(tls(w)).toEqual(before);
  });

  test("a failure, a success and a failure do not stop auto-launch", async () => {
    const w = world();
    ready(w);
    w.answer(() => BOOM);
    await w.tick();
    w.answer(() => ok0());
    await w.tick();
    w.answer(() => BOOM);
    await w.tick();
    expect(w.spawns).toHaveLength(4);
    expect(stops(w)).toEqual([]);
  });

  const between: [string, () => CommandResult][] = [
    ["a limit refusal", () => refusal("hq-full")],
    [
      "a per-card refusal",
      () => ({
        exitCode: 1,
        stdout: "",
        stderr: "devd spawn: refused: card A-1 has landed; nothing was created\n",
      }),
    ],
  ];
  for (const [name, answer] of between) {
    test(`${name} between two failures neither counts nor resets`, async () => {
      const w = world();
      w.fake.put("A-1", "Todo");
      for (const a of [() => BOOM, answer, () => BOOM]) {
        w.answer(a);
        await w.tick();
      }
      expect(w.spawns).toHaveLength(3);
      expect(stops(w)).toEqual(["p"]);
      expect(stopLines(w)).toHaveLength(1);
    });
  }

  test("a later Engineer session of the project lifts the stop", async () => {
    const w = world({ ...ONE, machines: { ...WORKERS, w1: { ...WORKERS.w1, slots: 4 } } });
    ready(w);
    w.answer(() => BOOM);
    await w.tick();
    await w.tick();
    expect(stops(w)).toEqual(["p"]);
    // A session of another project, and one at the stop's own time, do not lift it.
    engineerAfter(w, "q", 1000);
    engineerAfter(w, "p", 0);
    await w.tick();
    expect(w.spawns).toHaveLength(4);
    w.clock.advance(1000);
    engineerAfter(w, "p", 1);
    await w.tick();
    expect(w.spawns).toHaveLength(6);
    // One failure after the recovery does not stop auto-launch at once.
    w.answer(() => ok0());
    await w.tick();
    expect(w.spawns).toHaveLength(7);
    expect(stops(w)).toEqual(["p"]);
  });

  test("two failures in project a stop a only; b still starts and needs its own two", async () => {
    const config = {
      ...ONE,
      connections: { c: conn("K"), d: conn("K2") },
      projects: {
        a: { repo: "/repo/a", connection: "c" },
        b: { repo: "/repo/b", connection: "d" },
      },
    };
    const d = new FakeTracker(STATES);
    const w = world(config, { d });
    w.fake.put("A-1", "Todo");
    for (const c of ["B-1", "B-2", "B-3"]) d.put(c, "Todo");
    w.answer((card) => (card === "A-1" || card === "B-3" ? BOOM : ok0()));
    await w.tick();
    await w.tick();
    expect(stops(w)).toEqual(["a"]);
    // The project that goes first rotates each pass: a, b in the first, b, a in the second.
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["A-1", "B-1", "B-2", "A-1"]);
    expect(tls(w, "b").filter((t) => t.startsWith(STOPPED))).toEqual([]);
    w.answer(() => BOOM);
    await w.tick();
    expect(stops(w)).toEqual(["a"]);
    await w.tick();
    expect(stops(w)).toEqual(["a", "b"]);
  });
});

describe("named repository automatic admission", () => {
  const config = {
    ...ONE,
    machines: {
      ...WORKERS,
      w1: { ...WORKERS.w1, repos: { production: ["/w1/production"] } },
    },
    projects: {
      p: {
        ...ONE.projects.p,
        repos: { production: { path: "/repo/production" }, staging: { path: "/repo/staging" } },
      },
    },
  };

  const oneRepo = {
    ...config,
    machines: { ...WORKERS, w1: { ...WORKERS.w1, repos: { main: ["/w1/main"] } } },
    projects: { p: { ...ONE.projects.p, repos: { main: { path: "/repo/main" } } } },
  };

  async function selectionTells(w: ReturnType<typeof world>) {
    const tells: (readonly string[])[] = [];
    const over = {
      tick: {
        seams: {
          tell: async (argv: readonly string[]) => {
            tells.push(argv);
            return ok0();
          },
        },
      },
    };
    expect((await w.tick(over)).code).toBe(0);
    expect((await w.tick(over)).code).toBe(0);
    // The deferral is the blocker of the card: no tell is sent for it.
    expect(tells.filter((argv) => argv.join(" ").includes("repository-selection"))).toEqual([]);
    return w.db((store) =>
      store
        .listBlockers()
        .map((b) => [b.detail])
        .filter((d) => d.join(" ").includes("repository-selection")),
    );
  }

  test("a fresh card of a project with one named repo starts with that repo", async () => {
    const w = world(oneRepo);
    w.fake.put("R-1", "Todo");
    expect((await w.tick()).code).toBe(0);
    expect(w.spawns.map((s) => s.argv.join(" "))).toEqual([
      "spawn engineer --card R-1 --project p --no-hq --repo main",
    ]);
  });

  test("a Repo line picks the repository of a fresh card", async () => {
    const w = world(config);
    w.fake.put("R-1", "Todo", "card R-1", "text\nRepo: staging\nmore");
    expect((await w.tick()).code).toBe(0);
    expect(w.spawns.map((s) => s.argv.join(" "))).toEqual([
      "spawn engineer --card R-1 --project p --no-hq --repo staging",
    ]);
  });

  test("a prior session repo key wins over the Repo line", async () => {
    const w = world(config);
    w.fake.put("R-2", "Todo", "card R-2", "Repo: staging");
    // A name other than eng:<card> keeps the row from blocking fill; the newest session still gives the key.
    const prior = uuid();
    w.db((s) => {
      insertOpen(s, {
        session_id: prior,
        name: "prior:R-2",
        role: "engineer",
        card_id: "R-2",
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: "h",
        cwd: tempDir(),
        status: "running",
        started_at: 1_000,
        repo_key: "production",
      });
      s.recordSessionExit(prior, "done");
    });
    expect((await w.tick()).code).toBe(0);
    expect(w.spawns.map((s) => s.argv.join(" "))).toEqual([
      "spawn engineer --card R-2 --project p --no-hq --repo production",
    ]);
  });

  test("HQ's saved Repo line picks the repository when the tracker cannot read the card", async () => {
    const w = world(config);
    w.fake.put("R-3", "Todo", "card R-3", "plain text");
    w.db((s) => {
      s.saveCardText({
        card_id: LinearId.parse("R-3"),
        connection: "c",
        title: "card R-3",
        description: "text\nRepo: staging",
        saved_at: 1,
      });
      // The saved text is a new revision: it gets its own PASS.
      specPass(s, "R-3", "text\nRepo: staging", "card R-3");
    });
    w.fake.failOps.add("card");
    expect((await w.tick()).code).toBe(0);
    expect(w.spawns.map((s) => s.argv.join(" "))).toEqual([
      "spawn engineer --card R-3 --project p --no-hq --repo staging",
    ]);
  });

  test.each([
    ["no Repo line", "plain text"],
    ["an unconfigured key", "Repo: z"],
  ])("%s is deferred once with repository-selection", async (_n, description) => {
    const w = world(config);
    w.fake.put("R-1", "Todo", "card R-1", description);
    expect(await selectionTells(w)).toHaveLength(1);
    expect(w.spawns).toEqual([]);
  });

  test("two Repo lines start one Engineer with every repository, the first line first", async () => {
    const w = world(config);
    w.fake.put("R-1", "Todo", "card R-1", "Repo: production\nRepo: staging\nRepo: production");
    expect(await selectionTells(w)).toEqual([]);
    expect(w.spawns.map((s) => s.argv.join(" "))).toEqual([
      "spawn engineer --card R-1 --project p --no-hq --repo production --repo staging",
    ]);
  });

  test("a configured and an unconfigured Repo line are deferred with repository-selection", async () => {
    const w = world(config);
    w.fake.put("R-1", "Todo", "card R-1", "Repo: production\nRepo: z");
    expect(await selectionTells(w)).toHaveLength(1);
    expect(w.spawns).toEqual([]);
  });

  test("an unassigned ready card is deferred once instead of guessing the TL checkout", async () => {
    const w = world(config);
    w.fake.put("R-1", "Todo");
    const tells: (readonly string[])[] = [];
    const over = {
      tick: {
        seams: {
          tell: async (argv: readonly string[]) => {
            tells.push(argv);
            return ok0();
          },
        },
      },
    };
    expect((await w.tick(over)).code).toBe(0);
    expect((await w.tick(over)).code).toBe(0);
    expect(w.spawns).toEqual([]);
    // The deferral is the blocker of the card for its TL: no tell is sent.
    expect(tells.filter((argv) => argv.join(" ").includes("repository-selection"))).toEqual([]);
    const blockers = w.db((store) => store.listBlockers());
    expect(blockers).toHaveLength(1);
    expect(blockers[0]?.owner).toBe("tl:p");
    expect(blockers[0]?.detail).toContain("--repo <name>");
  });

  test("a stopped assigned task is retained without automatically launching a duplicate", async () => {
    const w = world(config);
    w.fake.put("R-1", "Todo");
    w.seed("R-1", "gone", "p", "w1", "production");
    expect((await w.tick()).code).toBe(0);
    expect(w.spawns).toEqual([]);
    expect(w.db((store) => store.newestEngineerSession("R-1"))).toMatchObject({
      project: "p",
      repo_key: "production",
      status: "gone",
    });
    expect(w.events("tick.not-started")).toContainEqual({
      kind: "tick.not-started",
      card: "R-1",
      project: "p",
      reason: "engineer",
    });
  });
});
