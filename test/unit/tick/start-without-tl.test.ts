/** With `tick.start_without_tl` the tick starts ready cards in ranked order with no live TL. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, RankKey } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { connectionOf } from "../../../src/tick/finish.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { candidates, wakeIdleTl } from "../../../src/tick/tl-wake.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { specPass, VALID_CARD_TEXT } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { GROOMED } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

type Options = {
  flag?: boolean;
  /** The project's own value; it wins over the global one. */
  projectFlag?: boolean;
  tl?: boolean;
  keys?: RankKey[];
  slots?: number;
  second?: boolean;
  allPaths?: boolean;
};

function world(o: Options = {}) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: {
      slots: o.slots ?? 1,
      ssh: { host: "h", user: "u", key: "/k" },
      repos: { p: ["/w1/p"] },
    },
  };
  const config: Config = {
    linear: { key_file: keyFile },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: {
      p: {
        repo: "/r",
        connection: "c",
        ...(o.projectFlag === undefined && o.allPaths !== true
          ? {}
          : {
              tick: {
                ...(o.projectFlag === undefined ? {} : { start_without_tl: o.projectFlag }),
                ...(o.allPaths === true ? { preflight_all_paths: true } : {}),
              },
            }),
      },
    },
    tick: { auto_spawn: true, ...(o.flag === undefined ? {} : { start_without_tl: o.flag }) },
    machines,
    maxEngineers: 4,
    ...(o.keys === undefined ? {} : { rank: { keys: o.keys } }),
  };
  if (o.second === true)
    machines.w2 = { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w2/p"] } };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  fake.projectList = [{ id: "pid", name: "p", url: "u" }];
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  const spawned: string[] = [];
  if (o.tl === true) addLiveTl(store, ["p"], clock.now(), runner);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const told: string[] = [];
  const scanRows: Record<string, unknown>[] = [];
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: scanRows }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv: readonly string[]) => {
        const card = String(argv[3]);
        spawned.push(card);
        // The production spawn stores the session row; the seam stores the same row.
        store.insertSession({
          session_id: `s-${card}`,
          name: `eng:${card}`,
          role: "engineer",
          card_id: card,
          project: "p",
          machine: "w1",
          runtime: "claude",
          handle: `h-${card}`,
          cwd: "/w1/p",
          status: "running",
          started_at: clock.now(),
        });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async (argv) => {
      told.push(String(argv[2]).split(". ")[0] ?? "");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  /** A PASS of the card's current text. */
  // The pre-launch check starts no process and sees its run as live.
  Object.assign(ctx, {
    preflightSeams: { platform: "linux", launch: () => true, active: () => true },
  });
  const pass = (card: string) =>
    specPass(store, card, fake.descriptions.get(card) ?? "", `card ${card}`);
  /** A card of the project, in a milestone, so the stall rules read it. */
  const put = (
    id: string,
    state: string,
    text = VALID_CARD_TEXT,
    extra: Record<string, unknown> = {},
  ) =>
    fake.put(id, state, `card ${id}`, text, {
      milestone: "M5",
      milestoneOrder: 5,
      project: "p",
      projectId: "pid",
      ...extra,
    });
  const reasons = (card: string) =>
    store
      .eventsOfKind("tick.not-started")
      .filter((e) => e.data.card === card)
      .map((e) => e.data.reason);
  const starts = () => store.eventsOfKind("tick.engineer-start");
  return {
    runner,
    fake,
    put,
    scanRows,
    store,
    ctx,
    pass,
    reasons,
    starts,
    spawned,
    told,
    tick: () => produceRules("p", ctx),
  };
}

type World = ReturnType<typeof world>;

describe("the flag starts a ready card with no live TL", () => {
  test("on: one start, one tick.engineer-start, no no-live-TL blocker", async () => {
    const w = world({ flag: true });
    w.put("B-1", "Todo");
    w.pass("B-1");
    await w.tick();
    expect(w.spawned).toEqual(["B-1"]);
    expect(w.starts().map((e) => e.data)).toMatchObject([
      { card: "B-1", session: "s-B-1", rule: "scheduler" },
    ]);
    expect(w.store.eventsOfKind("tick.blocker").length).toBe(0);
    expect(JSON.stringify(w.store.eventsOfKind("tick.blocker"))).not.toContain("no live TL");
  });

  test("off, and a project override of false: nothing starts", async () => {
    for (const o of [{ flag: false }, {}, { flag: true, projectFlag: false }]) {
      const w = world(o);
      w.put("B-1", "Todo");
      w.pass("B-1");
      await w.tick();
      expect(w.spawned).toEqual([]);
      expect(w.starts()).toEqual([]);
    }
  });

  test("a project override of true wins over a global false", async () => {
    const w = world({ flag: false, projectFlag: true });
    w.put("B-1", "Todo");
    w.pass("B-1");
    await w.tick();
    expect(w.spawned).toEqual(["B-1"]);
  });
});

describe("the gates still hold with the flag on and no TL", () => {
  const gates: {
    name: string;
    reason: string;
    set: (w: World, card: string) => void;
    clear: (w: World, card: string) => void;
  }[] = [
    {
      name: "no spec PASS",
      reason: "review",
      set: () => {},
      // The tick sends an unreviewed card back to Backlog; the TL reviews it and moves it to Todo.
      clear: (w, c) => {
        w.pass(c);
        w.put(c, "Todo");
        w.store.setCardStage(c, "backlog", "todo", "test");
        w.store.observeCardStage(c, "todo");
      },
    },
    {
      name: "a park",
      reason: "park",
      set: (w, c) =>
        recordPark(w.store, { card: c, project: "p", reason: "r", by: "tl:p", until: null }),
      clear: (w, c) => w.store.appendEvent("card.unparked", { card: c, project: "p", by: "tl:p" }),
    },
    {
      name: "a failed preflight",
      reason: "preflight",
      set: (w, c) => {
        w.put(
          c,
          "Todo",
          "## Acceptance criteria\n\nC1 | kind: pre-merge | run: `test -f ./nope` | assert: one\n   run: `test -f ./nope`\n",
        );
        w.pass(c);
      },
      clear: (w, c) => {
        w.put(c, "Todo", VALID_CARD_TEXT);
        w.pass(c);
      },
    },
  ];

  for (const g of gates) {
    test(`${g.name}: not started with its reason; started once only it is cleared`, async () => {
      const w = world({ flag: true, allPaths: true });
      w.put("B-1", "Todo");
      if (g.name === "a park") w.pass("B-1");
      g.set(w, "B-1");
      await w.tick();
      expect(w.spawned).toEqual([]);
      expect(w.reasons("B-1")).toContain(g.reason);
      g.clear(w, "B-1");
      w.pass("B-1");
      await w.tick();
      expect(w.spawned).toEqual(["B-1"]);
    });
  }

  test("a full slot count: not started with the slots reason; started with a slot free", async () => {
    const w = world({ flag: true, slots: 0 });
    w.put("B-1", "Todo");
    w.pass("B-1");
    await w.tick();
    expect(w.spawned).toEqual([]);
    expect(w.reasons("B-1")).toContain("slots");
    const free = world({ flag: true, slots: 1 });
    free.put("B-1", "Todo");
    free.pass("B-1");
    await free.tick();
    expect(free.spawned).toEqual(["B-1"]);
  });

  test("an open dependency: not started with the dependency reason; started once it is done", async () => {
    const w = world({ flag: true });
    w.put("A-9", "In Progress");
    w.put("B-1", "Todo", VALID_CARD_TEXT, {
      blockedBy: [{ id: LinearId.parse("A-9"), done: false }],
    });
    w.pass("B-1");
    await w.tick();
    expect(w.spawned).toEqual([]);
    expect(w.reasons("B-1")).toContain("dependency");
    w.put("A-9", "Done");
    w.put("B-1", "Todo");
    w.pass("B-1");
    await w.tick();
    expect(w.spawned).toEqual(["B-1"]);
  });

  test("a waitingFor hold: zero starts while it stands, a start once it is cleared", async () => {
    // The stopped A-50 ranks first and has no room under the lifecycle cap: it holds the slot.
    const w = world({ flag: true, slots: 3 });
    const row = (id: string, card: string, status: "running" | "gone") => {
      insertOpen(w.store, {
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p",
        machine: "w1",
        runtime: "fake",
        handle: id,
        cwd: `/w1/${id}`,
        status: "running",
        started_at: START,
      });
      if (status === "gone") w.store.recordSessionExit(id, "stop");
    };
    row("s-run", "R-1", "running");
    w.runner.status_.set("s-run", "running");
    row("s-held", "A-50", "gone");
    w.put("A-50", "In Progress", "", { priority: 1 });
    w.put("B-1", "Todo", VALID_CARD_TEXT, { priority: 3 });
    w.pass("B-1");
    Object.assign(w.ctx.life, { maxEngineers: 1 });
    await w.tick();
    expect(w.spawned).toEqual([]);
    Object.assign(w.ctx.life, { maxEngineers: 4 });
    await w.tick();
    expect(w.spawned).toEqual(["B-1"]);
  });
});

describe("a blocked Engineer that needs a slot keeps it", () => {
  test("a blocked scan row holds the ranked start of the same pass until it is gone", async () => {
    // w1 is full by a running Engineer and holds a blocked one that needs a slot; w2 has room.
    const w = world({ flag: true, slots: 1, second: true });
    const row = (id: string, card: string, status: "running" | "gone") => {
      insertOpen(w.store, {
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p",
        machine: "w1",
        runtime: "fake",
        handle: id,
        cwd: `/w1/${id}`,
        status: "running",
        started_at: START,
      });
      if (status === "gone") w.store.recordSessionExit(id, null);
    };
    row("s-run", "R-1", "running");
    w.runner.status_.set("s-run", "running");
    row("s-held", "A-50", "gone");
    w.put("A-50", "In Progress");
    w.store.appendEvent("review.refused", { card: "A-50", reason: "cap-reached" });
    w.store.appendEvent("card.blocked", { card: "A-50", session: "s-held", reason: "cap" });
    w.scanRows.push({
      project: "p",
      card_id: "A-50",
      machine: "w1",
      attention: "blocked",
      blocked_reason: "cap",
      unread_count: 0,
    });
    w.put("B-1", "Todo");
    w.pass("B-1");
    await w.tick();
    expect(w.spawned).toEqual([]);
    w.scanRows.length = 0;
    await w.tick();
    expect(w.spawned).toEqual(["B-1"]);
  });
});

describe("the ranked start comes before a scan-order resume", () => {
  test("a lower-ranked gone Engineer does not take the slot of the winning ready card", async () => {
    const w = world({ flag: true, slots: 1 });
    insertOpen(w.store, {
      session_id: "s-gone",
      name: "eng:A-60",
      role: "engineer",
      card_id: "A-60",
      project: "p",
      machine: "w1",
      runtime: "fake",
      handle: "s-gone",
      cwd: "/w1/gone",
      status: "running",
      started_at: START,
    });
    w.store.recordSessionExit("s-gone", null);
    // A started card now outranks a ready card, so the lower-ranked gone Engineer holds a ready card.
    w.put("A-60", "Todo", VALID_CARD_TEXT, { priority: 4 });
    w.scanRows.push({
      project: "p",
      card_id: "A-60",
      machine: "w1",
      attention: "gone",
      exit_reason: null,
      unread_count: 0,
    });
    w.put("B-1", "Todo", VALID_CARD_TEXT, { priority: 1 });
    w.pass("B-1");
    await w.tick();
    expect(w.spawned).toEqual(["B-1"]);
  });
});

describe("ready cards start in the ranked order", () => {
  const cards = (w: World) => {
    // Scan order lists B-1 first; the ranking puts the Urgent card first, then High.
    w.put("B-1", "Todo", VALID_CARD_TEXT, { priority: 4 });
    w.put("B-2", "Todo", VALID_CARD_TEXT, { priority: 1 });
    w.put("B-3", "Todo", VALID_CARD_TEXT, { priority: 2 });
    for (const c of ["B-1", "B-2", "B-3"]) w.pass(c);
  };
  const ranked = async (w: World) => {
    const open = connectionOf(w.ctx, "p");
    if (open === null) throw new Error("no connection");
    return ((await candidates(w.ctx, open, ["w1"], "p")) ?? []).map((p) => p.card);
  };

  test("one free slot: the start is the first of the ranking, with a live TL, no started key", async () => {
    const w = world({ flag: true, tl: true, keys: ["priority", "age"], slots: 1 });
    cards(w);
    const order = await ranked(w);
    expect(order.slice(0, 3)).toEqual(["B-2", "B-3", "B-1"]);
    await w.tick();
    expect(w.spawned).toEqual(order.slice(0, 1));
    expect(w.starts().map((e) => e.data.card)).toEqual(order.slice(0, 1));
  });

  test("two free slots: the first two of the ranking, in order", async () => {
    const w = world({ flag: true, tl: true, keys: ["priority", "age"], slots: 2 });
    cards(w);
    const order = await ranked(w);
    await w.tick();
    expect(w.spawned).toEqual(order.slice(0, 2));
    expect(w.spawned).not.toEqual(["B-1", "B-2"]);
  });
});

describe("the slot wake", () => {
  const wakeOf = async (flag: boolean) => {
    const w = world({ flag, tl: true });
    w.put("B-1", "Todo");
    w.pass("B-1");
    w.fake.put("G-1", "Backlog", "draft", GROOMED, {
      projectId: "pr",
      milestone: "M1",
      milestoneOrder: 1,
    });
    w.store.setIdleSince("test-tl-p", START - 120_000);
    await wakeIdleTl(w.ctx, "p", []);
    return w.told;
  };

  test("names the ready card with the flag off; with it on only the groom card", async () => {
    expect(await wakeOf(false)).toEqual([
      "devd tick: worker w1 has a free slot and B-1 is ready with no Engineer",
    ]);
    expect(await wakeOf(true)).toEqual([
      "devd tick: worker w1 has a free slot and G-1 needs grooming: it has no passed spec review",
    ]);
  });
});
