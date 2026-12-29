import { describe, expect, test } from "bun:test";
import type { Store } from "../../../src/core/store.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import {
  argvOf,
  conn,
  failing,
  ONE,
  ok0,
  quiet,
  type Row,
  refusal,
  STATES,
  spawnAct,
  stopAct,
  uuid,
  WORKERS,
  world,
} from "../../helpers/tick-finish-world.ts";

describe("devd tick, closeout handoff", () => {
  const TEXT =
    "MOX-9 landed with no closeout; post it with devd card comment MOX-9 '<text>' --closeout --project p";
  const land = (w: ReturnType<typeof world>, agoS: number, card = "MOX-9") => {
    if (!w.fake.cards.has(card)) w.fake.put(card, "In Progress");
    w.clock.advance(-agoS * 1000);
    const id = w.db((s) => s.appendEvent("card.landed", { card, connection: "c" }));
    w.clock.advance(agoS * 1000);
    return id;
  };
  const flags = (w: ReturnType<typeof world>) =>
    w
      .events("tick.flag")
      .map((e) => ({ card: e.card, key: e.key, text: e.text, project: e.project }));

  test("a landing older than 600 s is flagged on every tick, with the landing's id as key", async () => {
    const w = world();
    const id = land(w, 601);
    await w.tick();
    await w.tick();
    // The flag event is written once; each pass still holds the key in its run.
    const flag = { project: "p", card: "MOX-9", key: String(id), text: TEXT };
    expect(flags(w)).toEqual([flag]);
    expect(w.events("tick.run").map((r) => r.flag_keys)).toEqual([[String(id)], [String(id)]]);
  });

  test("600 s and 599 s are not old enough", async () => {
    for (const age of [600, 599]) {
      const w = world();
      land(w, age);
      await w.tick();
      expect(flags(w)).toEqual([]);
    }
  });

  test("any closeout after the landing stops the flag, also before a failed one", async () => {
    const w = world();
    land(w, 700);
    w.db((s) => s.appendEvent("card.closeout", { card: "MOX-9", connection: "c" }));
    w.db((s) => s.appendEvent("card.closeout-failed", { card: "MOX-9", connection: "c" }));
    await w.tick();
    expect(flags(w)).toEqual([]);
  });

  test("a failed closeout alone leaves the flag", async () => {
    const w = world();
    const id = land(w, 700);
    w.db((s) => s.appendEvent("card.closeout-failed", { card: "MOX-9", connection: "c" }));
    await w.tick();
    expect(flags(w).map((f) => f.key)).toEqual([String(id)]);
  });

  test("a second landing is flagged under its own id", async () => {
    const w = world();
    land(w, 5000);
    w.db((s) => s.appendEvent("card.closeout", { card: "MOX-9", connection: "c" }));
    const second = land(w, 601);
    await w.tick();
    expect(flags(w).map((f) => f.key)).toEqual([String(second)]);
  });

  test("a flag that cannot be recorded is a record error and the rest goes on", async () => {
    const w = world();
    land(w, 700, "MOX-9");
    const second = land(w, 700, "MOX-10");
    expect((await w.tick({ tick: { store: failing("tick.flag", 1) } })).code).toBe(1);
    expect(w.own().map((e) => [e.kind, e.stage ?? e.key])).toEqual([
      ["tick.error", "record"],
      ["tick.flag", String(second)],
    ]);
  });
});

describe("devd tick, rule order and projects", () => {
  test("stop comes before spawn, and a failed stop does not end the pass", async () => {
    const w = world();
    w.fake.put("A-1", "Done");
    w.fake.put("MOX-9", "Todo");
    const id = w.seed("A-1");
    w.rows.p = [quiet("A-1")];
    w.fake.put("Z-1", "In Progress");
    w.db((s) => {
      s.appendEvent("card.landed", { card: "Z-1", connection: "c" });
    });
    w.clock.advance(700_000);
    w.runner.failingStops = 1;
    expect((await w.tick()).code).toBe(1);
    expect(w.own().map((e) => `${e.kind}:${e.stage ?? e.action ?? ""}`)).toEqual([
      "tick.error:stop",
      "tick.act:spawn",
      "tick.flag:",
    ]);
    expect(w.runner.stops).toEqual([id]);
  });

  test("a stop is recorded before the spawn", async () => {
    const w = world();
    w.fake.put("A-1", "Done");
    w.fake.put("MOX-9", "Todo");
    const id = w.seed("A-1");
    w.rows.p = [quiet("A-1")];
    await w.tick();
    expect(w.own()).toEqual([stopAct(id, "A-1"), spawnAct("MOX-9")]);
  });

  test("one tick pass: a stopped project's refused card does not end the start for another project", async () => {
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
    w.fake.put("MOX-9", "Todo");
    d.put("B-2", "Todo");
    const stopped = "devd spawn: refused: project a is stopped; resume its TL first";
    w.answer((card) =>
      card === "MOX-9" ? { exitCode: 1, stdout: "", stderr: `${stopped}\n` } : ok0(),
    );
    await w.tick();
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-9", "B-2"]);
    const notStarted = w.events("tick.not-started").filter((e) => e.card === "MOX-9");
    expect(notStarted.map((e) => e.reason)).toEqual([stopped]);
  });

  test("projects run in name order with their own repos", async () => {
    const config = {
      ...ONE,
      connections: { c: conn("K"), d: conn("K2") },
      projects: {
        a: { repo: "/repo/a", connection: "c" },
        b: { repo: "/repo/b", connection: "d" },
      },
    };
    for (const generic of [false, true]) {
      const d = new FakeTracker(STATES);
      const w = world(config, { d });
      w.fake.put("MOX-9", "Todo");
      w.fake.put("MOX-10", "Todo");
      d.put("B-1", "Done");
      const id = w.seed("B-1", "running", "b");
      w.rows.b = [quiet("B-1")];
      w.answer((card) =>
        card === "MOX-10"
          ? generic
            ? { exitCode: 1, stdout: "", stderr: "devd spawn: broke\n" }
            : ok0()
          : refusal("hq-full"),
      );
      const r = await w.tick();
      expect(r.code).toBe(generic ? 1 : 0);
      // A generic refusal of the first card goes on to the next, which meets the limit.
      expect(w.spawns).toEqual(
        generic
          ? [
              { argv: argvOf("MOX-10", "a"), cwd: "/repo/a" },
              { argv: argvOf("MOX-9", "a"), cwd: "/repo/a" },
            ]
          : [{ argv: argvOf("MOX-10", "a"), cwd: "/repo/a" }],
      );
      expect(w.runner.stops).toEqual([id]);
    }
  });
});

describe("devd tick, old landings", () => {
  const DAY_S = 86_400;
  const landed = (w: ReturnType<typeof world>, ageS: number, card: string) => {
    if (!w.fake.cards.has(card)) w.fake.put(card, "In Progress");
    w.clock.advance(-ageS * 1000);
    w.db((s) => s.appendEvent("card.landed", { card, connection: "c" }));
    w.clock.advance(ageS * 1000);
  };
  const flagged = (w: ReturnType<typeof world>) => w.events("tick.flag").map((e) => e.card);

  test("with the default 2 days, 2 days is flagged, 1 s more is not, a closeout is never", async () => {
    const w = world();
    landed(w, 2 * DAY_S, "MOX-1");
    landed(w, 2 * DAY_S + 1, "MOX-2");
    landed(w, DAY_S, "MOX-3");
    w.db((s) => s.appendEvent("card.closeout", { card: "MOX-3", connection: "c" }));
    await w.tick();
    // The landed-no-verifier flags come first and name each landing with no Done mark; the closeout flag of MOX-1 is last.
    expect(flagged(w)).toEqual(["MOX-1", "MOX-2", "MOX-3", "MOX-1"]);
  });

  test("the cutoff comes from tick.closeout_max_age_days", async () => {
    const w = world({ ...ONE, tick: { closeout_max_age_days: 5 } });
    landed(w, 4 * DAY_S, "MOX-4");
    landed(w, 6 * DAY_S, "MOX-6");
    await w.tick();
    // Both landings have the landed-no-verifier flag, then MOX-4 has the closeout flag.
    expect(flagged(w)).toEqual(["MOX-4", "MOX-6", "MOX-4"]);
  });
});

describe("devd tick, sessions of done cards", () => {
  const goneRow = (card: string): Row => ({
    card_id: card,
    machine: "hq",
    state: "gone",
    attention: "gone",
    exit_reason: null,
    unread_count: 0,
  });
  const counts = (w: ReturnType<typeof world>) => ({
    resumes: w.db((s) => s.eventsOfKind("tick.act").filter((e) => e.data.action === "resume"))
      .length,
    flags: w.events("tick.flag").length,
    auto: w.db((s) => s.autoResumesOf(w.ids.get("A-1") ?? "", "crash")),
  });

  test("a gone session of a done card is not resumed or flagged, even after a resume", async () => {
    const w = world();
    w.fake.put("A-1", "Done");
    w.ids.set("A-1", w.seed("A-1", "gone"));
    w.db((s) => s.recordAutoResume(w.ids.get("A-1") ?? "", "crash"));
    w.rows.p = [goneRow("A-1")];
    expect((await w.tick()).code).toBe(0);
    expect(w.runner.resumes).toEqual([]);
    expect(counts(w)).toEqual({ resumes: 0, flags: 0, auto: 1 });
  });

  test("a done card's gone session with no earlier resume is not resumed either", async () => {
    const w = world();
    w.fake.put("A-1", "Done");
    w.ids.set("A-1", w.seed("A-1", "gone"));
    w.rows.p = [goneRow("A-1")];
    expect((await w.tick()).code).toBe(0);
    expect(w.runner.resumes).toEqual([]);
    expect(w.runner.queued).toBe(false);
    expect(counts(w)).toEqual({ resumes: 0, flags: 0, auto: 0 });
  });

  test("the same session of an in-progress card is resumed", async () => {
    const w = world();
    w.fake.put("A-1", "In Progress");
    w.db((s) =>
      specPass(s, "A-1", w.fake.descriptions.get("A-1") ?? "", w.fake.cards.get("A-1")?.title),
    );
    w.ids.set("A-1", w.seed("A-1", "gone"));
    w.rows.p = [goneRow("A-1")];
    await w.tick();
    expect(counts(w).resumes).toBe(1);
  });
});

describe("devd tick, sessions of canceled cards", () => {
  const goneRow = (card: string): Row => ({
    card_id: card,
    machine: "hq",
    state: "gone",
    attention: "gone",
    exit_reason: null,
    unread_count: 0,
  });
  const setups: [string, string | undefined, string][] = [
    ["the default state", undefined, "Canceled"],
    ["states.canceled: Dropped", "Dropped", "Dropped"],
  ];
  for (const [label, canceled, name] of setups) {
    test(`with ${label}, a finished session is stopped and a gone one is not resumed`, async () => {
      // With Dropped configured the team has no state named Canceled at all.
      const states = STATES.filter((x) =>
        canceled === undefined ? x.name !== "Dropped" : x.name !== "Canceled",
      );
      const tracker = new FakeTracker(states);
      const w = world({ ...ONE, connections: { c: conn("K", "Done", canceled) } }, { c: tracker });
      tracker.put("A-1", name);
      tracker.put("A-2", name);
      const running = w.seed("A-1");
      w.seed("A-2", "gone");
      w.rows.p = [quiet("A-1"), goneRow("A-2")];
      // The card end moves the row; the check of the units on HQ, which runs before the projects
      // in a pass, stops the unit that it lists in the next check.
      w.runner.loaded = [running];
      expect((await w.tick()).code).toBe(0);
      expect(w.db((s) => s.getSession(running)?.state)).toBe("ended");
      w.clock.advance(10 * 60_000);
      expect((await w.tick()).code).toBe(0);
      expect(w.runner.stops).toEqual([running]);
      expect(w.runner.resumes).toEqual([]);
      expect(w.events("tick.flag")).toEqual([]);
    });
  }

  test("with Dropped configured, a card in a Canceled state without a type is still open work", async () => {
    // A state the tracker types canceled is closed under any name; the name rule is for the rest.
    const tracker = new FakeTracker(
      STATES.map((x) => (x.name === "Canceled" ? { id: x.id, name: x.name } : x)),
    );
    const w = world({ ...ONE, connections: { c: conn("K", "Done", "Dropped") } }, { c: tracker });
    tracker.put("A-1", "Canceled");
    w.seed("A-1");
    w.rows.p = [quiet("A-1")];
    await w.tick();
    expect(w.runner.stops).toEqual([]);
  });
});

describe("devd tick, fill order", () => {
  const ONE_SLOT = {
    ...ONE,
    machines: { hq: { slots: 1 }, w1: { ...WORKERS.w1, slots: 1 } },
  };

  test("an Urgent card starts before an older card with no priority", async () => {
    const w = world(ONE_SLOT);
    w.fake.put("MOX-9", "Todo", "t", "", { rank: 1 });
    w.fake.put("MOX-10", "Todo", "t", "", { rank: 9, priority: 1 });
    await w.tick();
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-10"]);
  });

  test("with equal priority the older card starts, not the lower rank, number or id text", async () => {
    const w = world(ONE_SLOT);
    const M3 = { project: "p", projectId: "pid", milestone: "M3", milestoneOrder: 3 };
    w.fake.put("MOX-3", "Todo", "t", "", { ...M3, rank: 1, createdAt: 200 });
    w.fake.put("MOX-20", "Todo", "t", "", { ...M3, rank: 10, createdAt: 100 });
    await w.tick();
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-20"]);
  });

  test("a card of the current milestone starts before cards of the next one", async () => {
    const w = world({
      ...ONE,
      machines: { hq: { slots: 3 }, w1: { ...WORKERS.w1, slots: 3 } },
      projects: { p: { repo: "/repo/p", connection: "c", current_milestone: "M3" } },
    });
    const at = (m: string, n: number) => ({
      project: "p",
      projectId: "pid",
      milestone: m,
      milestoneOrder: n,
    });
    w.fake.put("MOX-30", "Todo", "t", "", { ...at("M4", 4), rank: 1, createdAt: 100 });
    w.fake.put("MOX-31", "Todo", "t", "", { ...at("M4", 4), rank: 2, createdAt: 110 });
    w.fake.put("MOX-32", "Todo", "t", "", { ...at("M3", 3), rank: 9, createdAt: 900 });
    await w.tick();
    const started = w.spawns.map((s) => s.argv[3]);
    expect(started[0]).toBe("MOX-32");
    expect(started).toHaveLength(1);
  });
});

describe("devd tick, fill never uses hq", () => {
  const cfg = (machines: Record<string, unknown>) => ({ ...ONE, machines });
  const W1 = WORKERS.w1;
  const setup = (machines: Record<string, unknown>) => {
    const w = world(cfg(machines));
    w.fake.put("MOX-9", "Todo");
    return w;
  };

  test("hq and w1 free: one spawn is asked for, and only while a worker has room", async () => {
    const w = setup({ hq: { slots: 1 }, w1: { ...W1, slots: 1 } });
    w.fake.put("MOX-10", "Todo");
    await w.tick();
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-10"]);
  });

  test("only hq free, no worker configured, or every worker full: nothing is spawned", async () => {
    const hqOnly = setup({ hq: { slots: 1 } });
    await hqOnly.tick();
    expect(hqOnly.spawns).toEqual([]);
    const full = setup({ hq: { slots: 1 }, w1: { ...W1, slots: 1 } });
    full.db((s) =>
      insertOpen(s, {
        session_id: uuid(),
        name: "eng:X-1",
        role: "engineer",
        card_id: "X-1",
        project: "p",
        machine: "w1",
        runtime: "fake",
        handle: "h",
        cwd: "/w1/p",
        status: "running",
        started_at: 1_000,
      }),
    );
    await full.tick();
    expect(full.spawns).toEqual([]);
  });

  test("hq free and w1 stopped: nothing is spawned", async () => {
    const w = setup({ hq: { slots: 1 }, w1: { ...W1, slots: 1 } });
    w.db((s) =>
      s.setMachinePower({ machine: "w1", state: "stopped", changed_at: 1, idle_polls: 0 }),
    );
    await w.tick();
    expect(w.spawns).toEqual([]);
  });
});

describe("devd tick, a card that spawn refuses for its text", () => {
  const ONE_SLOT = { ...ONE, machines: { ...WORKERS, w1: { ...WORKERS.w1, slots: 1 } } };
  const NO_CRITERIA = "card A-1 has no numbered acceptance criteria; nothing was created";
  const BAD_DECIDED = "card A-1 has a malformed Decided section; nothing was created";
  const refusing = (reason: string): CommandResult => ({
    exitCode: 1,
    stdout: "",
    stderr: `devd spawn: refused: ${reason}\n`,
  });
  const skipActs = (w: ReturnType<typeof world>) =>
    w.events("tick.act").filter((e) => e.action === "skip");
  const comments = (w: ReturnType<typeof world>) => w.fake.comments.map((c) => c.body);
  const errors = (w: ReturnType<typeof world>) => w.events("tick.error");
  const started = (w: ReturnType<typeof world>) =>
    w
      .events("tick.act")
      .filter((e) => e.action === "spawn")
      .map((e) => e.card);

  function setup(config: Record<string, unknown> = ONE_SLOT) {
    const w = world(config);
    for (const c of ["A-1", "B-1", "C-1"]) w.fake.put(c, "Todo");
    let reason: string | null = NO_CRITERIA;
    w.answer((card) => (card === "A-1" && reason !== null ? refusing(reason) : ok0()));
    return {
      w,
      fix: (r: string | null) => {
        reason = r;
      },
    };
  }

  test("skips A, comments once, starts B, and keeps the comment once", async () => {
    const { w, fix } = setup();
    expect((await w.tick()).code).toBe(0);
    expect(started(w)).toEqual(["B-1"]);
    expect(errors(w)).toEqual([]);
    expect(comments(w)).toHaveLength(1);
    expect(comments(w)[0]).toStartWith("not started: card A-1 has no numbered acceptance criteria");
    expect(skipActs(w)).toHaveLength(1);

    expect((await w.tick()).code).toBe(0);
    expect(w.spawns.filter((s) => s.argv[3] === "A-1")).toHaveLength(2);
    expect(comments(w)).toHaveLength(1);
    expect(skipActs(w)).toHaveLength(1);

    fix(BAD_DECIDED);
    await w.tick();
    expect(comments(w)).toHaveLength(2);
    expect(comments(w)[1]).toContain("malformed Decided section");

    fix(null);
    await w.tick();
    expect(started(w)).toContain("A-1");
    expect(comments(w)).toHaveLength(2);
  });

  test("a failed comment is an error with no skip act, and B still starts", async () => {
    const { w } = setup(ONE_SLOT);
    w.fake.failOps.add("comment");
    expect((await w.tick()).code).toBe(1);
    expect(errors(w).map((e) => [e.card, e.stage])).toEqual([["A-1", "card"]]);
    expect(skipActs(w)).toEqual([]);
    expect(started(w)).toEqual(["B-1"]);
    w.fake.failOps.delete("comment");
    await w.tick();
    expect(comments(w)).toHaveLength(1);
    expect(skipActs(w)).toHaveLength(1);
  });

  test("a lost skip act is a record error; the next tick comments again", async () => {
    const { w } = setup(ONE_SLOT);
    const lose = (s: Store): Store => {
      let first = true;
      return new Proxy(s, {
        get(t, prop) {
          if (prop === "appendEvent")
            return (k: string, data: Parameters<Store["appendEvent"]>[1]) => {
              if (k === "tick.act" && data.action === "skip" && first) {
                first = false;
                throw new Error("disk full");
              }
              return t.appendEvent(k, data);
            };
          const v = Reflect.get(t, prop);
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    };
    expect((await w.tick({ tick: { seams: {}, store: lose } })).code).toBe(1);
    expect(errors(w).map((e) => [e.card, e.stage])).toEqual([["A-1", "record"]]);
    expect(started(w)).toEqual(["B-1"]);
    expect(comments(w)).toHaveLength(1);
    await w.tick();
    expect(comments(w)).toHaveLength(2);
    expect(skipActs(w)).toHaveLength(1);
  });

  test.each([
    ["no numbered criteria", NO_CRITERIA],
    ["malformed Decided", BAD_DECIDED],
    ["landed", "card A-1 has landed; nothing was created"],
    ["done", "card A-1 is in Done; nothing was created"],
  ])("%s: A is skipped, commented once, and B takes the only slot", async (_n, reason) => {
    const { w, fix } = setup(ONE_SLOT);
    fix(reason);
    expect((await w.tick()).code).toBe(0);
    expect(errors(w)).toEqual([]);
    expect(comments(w)).toEqual([`not started: ${reason}`]);
    expect(started(w)).toEqual(["B-1"]);
  });

  test("a refusal that names another card is a spawn error and stops filling", async () => {
    const { w, fix } = setup();
    fix("card Y-1 has no numbered acceptance criteria; nothing was created");
    expect((await w.tick()).code).toBe(1);
    expect(errors(w).map((e) => e.stage)).toEqual(["spawn"]);
    expect(w.spawns).toHaveLength(2);
    expect(comments(w)).toEqual([]);
  });
});
