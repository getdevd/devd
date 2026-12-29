import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import type { FlagWritten, TickCtx } from "../../../src/tick/pass.ts";
import { newTally, tickProject } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

async function rig() {
  const stuck = await import("../../../src/tick/stuck.ts").catch(() => null);
  const stall = await import("../../../src/tick/stall.ts").catch(() => null);
  const park = await import("../../../src/tick/park.ts").catch(() => null);
  expect(stuck?.idleWork).toBeDefined();
  expect(stall?.parkExpiry).toBeDefined();
  expect(park?.recordPark).toBeDefined();
  if (!stuck || !stall || !park) throw new Error("module missing");
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const fake = new FakeTracker(STATES);
  fake.projectList = [{ id: "pid", name: "p", url: "u" }];
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const o = Store.open(join(dir, "devd.db"), clock);
  if (!o.ok) throw new Error(o.error.kind);
  const store = o.value;
  const sent: { to: string; text: string }[] = [];
  const put = (id: string, state: string, blockers: string[] = []) => {
    if (state === "Todo") {
      store.addSpecReview({
        card_id: id,
        round: 1,
        verdict: "PASS",
        reply: "",
        draft_sha256: "0".repeat(64),
        draft: null,
      });
      seedSpecState(store, id, "PASS", "", `card ${id}`);
    }
    return fake.put(id, state, `card ${id}`, "", {
      milestone: "M5",
      milestoneOrder: 5,
      project: "p",
      projectId: "pid",
      blockedBy: blockers.map((b) => ({ id: LinearId.parse(b), done: false })),
    });
  };
  const session = (name: string, status: SessionRow["status"] = "running") =>
    store.insertSession({
      session_id: `s-${name}-${status}-${clock.now()}`,
      name,
      role: name === "em" ? "em" : name.startsWith("tl") ? "tl" : "engineer",
      card_id: name.startsWith("eng:") ? name.slice(4) : null,
      project: name === "em" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: name,
      cwd: "/w",
      status,
      started_at: clock.now(),
    });
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx = (): TickCtx => ({
    config,
    env: { K: "k" },
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    tell: async (argv, before) => {
      before?.();
      sent.push({ to: String(argv[1]), text: String(argv[2]) });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  const pass = () =>
    tickProject("p", ctx(), async (project, c) => {
      const flags: FlagWritten[] = [];
      await stuck.idleWork(c, project, flags);
      await stall.parkExpiry(c, project);
      return flags;
    });
  const advance = (min: number) => clock.advance(min * MIN);
  const settle = async () => {
    await pass();
    advance(60);
    await pass();
  };
  return { put, session, pass, advance, settle, sent, store, fake, clock, park };
}

type Rig = Awaited<ReturnType<typeof rig>>;
const parkHead = (r: Rig, until: number | null = null) => {
  r.put("A-9", "Backlog");
  r.put("A-1", "Todo", ["A-9"]);
  r.session("tl:p");
  r.session("em");
  r.park.recordPark(r.store, {
    card: "A-9",
    project: "p",
    reason: "wait for the owner",
    by: "tl:p",
    until,
    role: "owner",
  });
};

describe("stalled work", () => {
  test("a Todo card behind a parked head gives one notice naming the head and its park", async () => {
    const r = await rig();
    parkHead(r);
    await r.settle();
    await r.pass();
    const told = r.sent.filter((m) => m.to === "em");
    expect(told).toHaveLength(1);
    const text = told[0]?.text ?? "";
    expect(text).toContain("A-9 (park:");
    expect(text).toContain('operator note: "wait for the owner"');
    expect(text).toContain("blocks A-1");
    expect(text.match(/\(park:/g)).toHaveLength(1);
  });

  test("the reason is one of slots, dependency, park or review, computed from records", async () => {
    const mod = await import("../../../src/tick/blockers.ts").catch(() => null);
    expect(mod?.computeBlockers).toBeDefined();
    if (!mod) return;
    type Node = { id: string; state: string; blockers: string[]; complete: boolean };
    const node = (id: string, state: string, blockers: string[] = []): [string, Node] => [
      id,
      { id, state, blockers, complete: true },
    ];
    const facts = (over: Partial<Parameters<typeof mod.computeBlockers>[1]> = {}) => ({
      graph: new Map([node("A-1", "Todo", ["A-9"]), node("A-9", "In Progress")]),
      parks: new Map(),
      now: 0,
      room: 1,
      specPassed: () => true,
      openAsk: () => null,
      backlog: "Backlog",
      ready: "Todo",
      done: "Done",
      ...over,
    });
    const kinds = (over = {}) => mod.computeBlockers("A-1", facts(over)).map((b) => b.kind);
    expect(kinds()).toEqual(["dependency"]);
    expect(kinds({ room: 0 })).toEqual(["slots"]);
    const backlogged = new Map([node("A-1", "Todo", ["A-9"]), node("A-9", "Backlog")]);
    expect(kinds({ graph: backlogged, specPassed: () => false })).toEqual(["review"]);
    const park = { id: 1, card: "A-9", project: "p", reason: "r", by: "x", until: null, at: 0 };
    const parked = mod.computeBlockers("A-1", facts({ parks: new Map([["A-9", park]]) }));
    expect(parked.map((b) => [b.kind, b.head])).toEqual([["park", "A-9"]]);
    // A Todo card without a passed spec review is not startable either.
    expect(
      mod
        .computeBlockers(
          "A-3",
          facts({ graph: new Map([node("A-3", "Todo")]), specPassed: () => false }),
        )
        .map((b) => b.kind),
    ).toEqual(["review"]);
    // Two open chains name two heads; the same head is named once.
    const two = new Map([
      node("A-1", "Todo", ["A-8", "A-9"]),
      node("A-8", "In Progress"),
      node("A-9", "In Progress"),
    ]);
    expect(mod.computeBlockers("A-1", facts({ graph: two })).map((b) => b.head)).toEqual([
      "A-8",
      "A-9",
    ]);
    // A diamond joins on one head: the join card is no head of its own.
    const diamond = new Map([
      node("A-1", "Todo", ["A-9", "A-8"]),
      node("A-8", "In Progress", ["A-9"]),
      node("A-9", "In Progress"),
    ]);
    expect(mod.computeBlockers("A-1", facts({ graph: diamond })).map((b) => b.head)).toEqual([
      "A-9",
    ]);
    // A cycle beside a valid head is reported as unknown, and the valid head is kept.
    const loop = new Map([
      node("A-1", "Todo", ["A-9", "A-7"]),
      node("A-7", "In Progress", ["A-6"]),
      node("A-6", "In Progress", ["A-7"]),
      node("A-9", "In Progress"),
    ]);
    expect(mod.computeBlockers("A-1", facts({ graph: loop })).map((b) => [b.head, b.kind])).toEqual(
      [
        ["A-9", "dependency"],
        ["A-7", "unknown"],
      ],
    );
    // A finished prerequisite leaves nothing to wait for.
    expect(mod.computeBlockers("A-1", facts({ graph: new Map([node("A-1", "Todo")]) }))).toEqual(
      [],
    );
  });

  test("a comment in the tracker changes no reason; only a park record does", async () => {
    const r = await rig();
    r.session("tl:p");
    r.put("A-9", "In Progress");
    r.fake.put("A-1", "Todo", "card A-1", "", {
      milestone: "M5",
      milestoneOrder: 5,
      project: "p",
      projectId: "pid",
      blockedBy: [{ id: LinearId.parse("A-9"), done: false }],
    });
    await r.pass();
    const before = r.store.latestNotStarted("p", ["A-1"]).get("A-1");
    expect(before?.reason).toBe("dependency");
    r.fake.comments.push({ id: "A-1", body: "parked until reviewed again" });
    r.advance(1);
    await r.pass();
    expect(r.store.latestNotStarted("p", ["A-1"]).get("A-1")).toEqual(before);
    r.park.recordPark(r.store, { card: "A-9", project: "p", reason: "r", by: "tl:p", until: null });
    await r.pass();
    expect(r.store.latestNotStarted("p", ["A-1"]).get("A-1")?.reason).toBe("park");
  });

  test("an expired park raises one notice and stays; an Engineer start clears the notice", async () => {
    const r = await rig();
    parkHead(r, r.clock.now() + 30 * MIN);
    await r.pass();
    expect(r.sent.some((m) => m.text.includes("expired"))).toBe(false);
    r.advance(31);
    await r.pass();
    await r.pass();
    expect(r.sent.filter((m) => m.text.includes("expired at"))).toHaveLength(1);
    expect(r.park.activeParks(r.store).has("A-9")).toBe(true);
    r.advance(1);
    r.session("eng:A-1");
    await r.pass();
    expect(r.store.eventsOfKind("tick.park-expired-clear")).toHaveLength(1);
    expect(r.store.eventsOfKind("tick.idle-clear")).toHaveLength(1);
  });

  test("an unpark by the operator clears the blocker; nothing else does", async () => {
    const r = await rig();
    parkHead(r);
    await r.pass();
    r.advance(120);
    await r.pass();
    expect(r.park.activeParks(r.store).has("A-9")).toBe(true);
    r.park.recordUnpark(r.store, "A-9", "p", "tl:p");
    r.put("A-9", "Done");
    r.put("A-1", "Todo");
    await r.pass();
    const last = r.store.latestNotStarted("p", ["A-1"]).get("A-1");
    expect(last?.reason).toBe("none");
  });

  test("an acknowledged ask is not an answer; a reply from the recipient is", async () => {
    const r = await rig();
    r.put("A-1", "Todo");
    r.session("tl:p");
    const ask = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:p",
      text: "which?",
    });
    await r.pass();
    expect(r.store.latestNotStarted("p", ["A-1"]).get("A-1")?.reason).toBe("decision");
    r.store.ackMessages([ask], ["tl:p"]);
    r.advance(1);
    await r.pass();
    expect(r.store.latestNotStarted("p", ["A-1"]).get("A-1")?.reason).toBe("decision");
    r.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "this",
      reply_to: ask,
    });
    await r.pass();
    expect(r.store.latestNotStarted("p", ["A-1"]).get("A-1")?.reason).toBe("none");
  });

  test("a blocker that cannot be checked stays blocked and opens one blocker for the TL", async () => {
    const r = await rig();
    r.session("tl:p");
    // A-7 is blocked by a card the open graph does not hold.
    r.put("A-1", "Todo", ["A-7"]);
    await r.pass();
    await r.pass();
    // The unknown blocker is the card's blocker for its TL, once, with no message.
    expect(r.sent.filter((m) => m.to === "tl:p")).toHaveLength(0);
    expect(r.store.listBlockers()).toHaveLength(1);
    expect(r.store.latestNotStarted("p", ["A-1"]).get("A-1")?.reason).toBe("unknown");
    r.put("A-7", "Todo");
    await r.pass();
    expect(r.store.eventsOfKind("tick.unknown-clear")).toHaveLength(1);
  });

  test("a park belongs to its project: another project neither sees nor lifts it", async () => {
    const r = await rig();
    r.park.recordPark(r.store, {
      card: "A-9",
      project: "other",
      reason: "r",
      by: "x",
      until: null,
    });
    expect(r.park.activeParks(r.store, "p").has("A-9")).toBe(false);
    expect(r.park.activeParks(r.store, "other").has("A-9")).toBe(true);
    r.park.recordUnpark(r.store, "A-9", "p", "tl:p");
    expect(r.park.activeParks(r.store, "other").has("A-9")).toBe(true);
  });
});
