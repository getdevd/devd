/** The fill pass with a list of step epics: the current step first, one step of pull-ahead. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const OK = { exitCode: 0, stdout: "", stderr: "" };
const PickData = z.object({ card: z.string(), outcome: z.string(), reason: z.string() });
const FocusData = z.object({
  current: z.string().optional(),
  next: z.string().optional(),
  refused: z.array(z.object({ card: z.string(), reason: z.string() })),
});
const AHEAD = "pull-ahead from A-2 while A-1 has no startable card";

/** Steps A-1, A-2, A-3 with the cards of the pull-ahead rule; `slots` Engineers may still start. */
function world(slots: number, epics: string[] | null = ["A-1", "A-2", "A-3"]) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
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
        repo: "/r/p",
        connection: "c",
        ...(epics === null ? {} : { focus_epic: epics }),
        max_engineers: slots,
      },
    },
    tick: { auto_spawn: true },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 9, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const clock = new FakeClock(START);
  const store = Store.open(join(dir, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const tracker = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: tracker });
  const runner: SessionRunner = new StubRunner();
  runner.probeLive = async () => ok(true);
  store.value.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "tl-p",
    cwd: "/unused",
    status: "running",
    started_at: START,
    secret_hash: "a".repeat(64),
  });
  const spawned: string[] = [];
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store: store.value,
    life: { clock, runner },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    seams: {
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        return OK;
      },
    },
    tell: async () => OK,
  };
  const urgent = new Set<string>();
  /** A ready card whose spec passed, under a step epic, with the ids of its open blockers. */
  const card = (id: string, parent: string, ...blockers: string[]) => {
    tracker.put(id, "Todo", `card ${id}`, "", {
      parent,
      priority: urgent.has(id) ? 1 : 3,
      blockedBy: blockers.map((b) => ({ id: LinearId.parse(b), done: false })),
    });
    store.value.addSpecReview({
      card_id: id,
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: "0".repeat(64),
      draft: null,
    });
    seedSpecState(store.value, id, "PASS");
  };
  const starts = () => store.value.eventsOfKind("tick.pick").map((e) => PickData.parse(e.data));
  const focus = () => store.value.eventsOfKind("tick.focus").map((e) => FocusData.parse(e.data));
  const reads = () => tracker.calls.filter((c) => c.op === "cardsInStates").length;
  const stateReads = () => tracker.calls.filter((c) => c.op === "states").length;
  return {
    tracker,
    card,
    urgent,
    spawned,
    starts,
    focus,
    reads,
    stateReads,
    pass: () => fillSlots(ctx, "p"),
  };
}

/** Step A-1: a1, and a2 blocked by a1. Step A-2: b1, and b2 blocked by a2. Step A-3: c1. */
function steps(slots: number) {
  const w = world(slots);
  w.card("A-11", "A-1");
  w.card("A-12", "A-1", "A-11");
  w.card("A-21", "A-2");
  w.card("A-22", "A-2", "A-12");
  w.card("A-31", "A-3");
  return w;
}

describe("pull-ahead", () => {
  test("with 3 free slots a1 starts, then b1; b2 and c1 are refused with their reasons", async () => {
    const w = steps(3);
    await w.pass();
    expect(w.spawned).toEqual(["A-11", "A-21"]);
    const refused = Object.fromEntries(
      (w.focus()[0]?.refused ?? []).map((r) => [r.card, r.reason]),
    );
    expect(refused["A-22"]).toContain("A-12");
    expect(refused["A-31"]).toContain("A-3");
    expect(refused["A-31"]).toContain("A-1");
    const picks = w.starts().filter((p) => p.outcome === "start");
    expect(picks.map((p) => p.card)).toEqual(["A-11", "A-21"]);
    expect(picks[1]?.reason).toBe(AHEAD);
    expect(picks[0]?.reason).not.toBe(AHEAD);
  });

  test("with 1 free slot only a1 starts", async () => {
    const w = steps(1);
    await w.pass();
    expect(w.spawned).toEqual(["A-11"]);
  });

  test("with 2 free slots a1 and b1 start in that order", async () => {
    const w = steps(2);
    await w.pass();
    expect(w.spawned).toEqual(["A-11", "A-21"]);
  });

  test("a next-step card is never ordered before a current-step card", async () => {
    const w = world(3);
    // The next step's card ranks first by priority; the current step's card still goes first.
    w.urgent.add("A-21");
    w.card("A-21", "A-2");
    w.card("A-11", "A-1");
    await w.pass();
    expect(w.spawned).toEqual(["A-11", "A-21"]);
  });

  test("the pass reads the open cards once, as it did with one epic", async () => {
    const list = world(3);
    list.card("A-11", "A-1");
    list.card("A-21", "A-2");
    await list.pass();
    const one = world(3, ["A-1"]);
    one.card("A-11", "A-1");
    one.card("A-21", "A-2");
    await one.pass();
    expect(list.reads()).toBe(one.reads());
    // With no focus at all, the pass reads the states as often as with a list.
    const none = world(3, null);
    none.card("A-11", "A-1");
    none.card("A-21", "A-2");
    await none.pass();
    expect(list.reads()).toBe(none.reads());
    expect(list.stateReads()).toBe(none.stateReads());
  });

  test("with every step done the event has no current step and no card starts", async () => {
    const w = world(3);
    w.card("A-31", "A-9");
    await w.pass();
    expect(w.spawned).toEqual([]);
    expect(w.focus()[0]?.current).toBeUndefined();
  });
});

describe("the tick-focus event", () => {
  test("names the current and the next step and lists the refused cards", async () => {
    const w = steps(3);
    await w.pass();
    const events = w.focus();
    expect(events).toHaveLength(1);
    expect(events[0]?.current).toBe("A-1");
    expect(events[0]?.next).toBe("A-2");
    expect(events[0]?.refused.map((r) => r.card).sort()).toEqual(["A-22", "A-31"]);
  });

  test("lists at most 20 refused cards", async () => {
    const w = world(1);
    w.card("A-11", "A-1");
    for (let i = 0; i < 25; i++) w.card(`A-${100 + i}`, "A-3");
    await w.pass();
    expect(w.focus()).toHaveLength(1);
    expect(w.focus()[0]?.refused).toHaveLength(20);
  });

  test("a started card of a later step resumes as before: the fill pass never lists it", async () => {
    const w = world(3);
    w.card("A-11", "A-1");
    w.tracker.put("A-31", "In Progress", "started", "", { parent: "A-3" });
    await w.pass();
    expect(w.spawned).toEqual(["A-11"]);
  });
});
