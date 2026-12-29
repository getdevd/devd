/**
 * A ready-low message is sent once for a ready count, acked or not, at any age. A lower count sends
 * one more.
 * A ready card that cannot start (parked, blocked, owner-gated) does not count toward the floor.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { withAlarmTold } from "../../helpers/alarm-messages.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world(readyCards = 3) {
  const dir = tempDir();
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 6, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/r"] } },
    },
    tick: { ready_floor: 5 },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const session = (id: string, name: string, role: "tl" | "engineer", card: string | null) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: clock.now(),
    });
  session("tl-p", "tl:p", "tl", null);
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  for (const id of ["A-1", "A-2", "A-3"].slice(0, readyCards)) fake.put(id, "Todo", id);
  fake.put("A-4", "Backlog", "x");
  fake.put("A-5", "Backlog", "y");
  const { factory } = fakeFactory({ c: fake });
  const pushed: { id: number; text: string }[] = [];
  const told = withAlarmTold(store, pushed, "ready-low", "tl:p");
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    tell: async (argv: readonly string[]) => {
      const text = argv[2] ?? "";
      const id = store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tick",
        to: "tl:p",
        text,
      });
      pushed.push({ id, text });
      return { exitCode: 0, stdout: `queued ${id}\n`, stderr: "" };
    },
  };
  const ackLast = () => {
    const last = told.at(-1);
    if (last === undefined) throw new Error("no wake to ack");
    expect(store.ackMessages([last.id], ["tl:p"]).ok).toBe(true);
  };
  /** One pass after `advanceMin` minutes: the ready-low text it sent, or null. */
  const pass = async (advanceMin: number): Promise<string | null> => {
    clock.advance(advanceMin * MIN);
    const before = told.length;
    await wakeReadyLow(ctx, "p");
    return told.length > before ? (told.at(-1)?.text ?? null) : null;
  };
  /** The tracker reads of the Backlog: the list and each card read. */
  const backlogReads = () =>
    fake.calls.filter(
      (c) => (c.op === "cardsInStates" && c.stateIds.includes("s-back")) || c.op === "card",
    ).length;
  const held = () => store.eventsOfKind("tlwake.held").map((e) => e.data);
  return { ctx, store, fake, told, clock, session, ackLast, pass, backlogReads, held };
}

describe("an acked ready-low message", () => {
  test("is not repeated at 30 minutes when the request is unchanged", async () => {
    const w = world(0);
    expect(await w.pass(0)).toEqual(expect.stringContaining("0 ready"));
    w.ackLast();
    expect(await w.pass(31)).toBeNull();
    expect(w.told).toHaveLength(1);
  });

  test("is not repeated under 30 minutes", async () => {
    const w = world(0);
    expect(await w.pass(0)).not.toBeNull();
    w.ackLast();
    expect(await w.pass(29)).toBeNull();
    expect(w.told).toHaveLength(1);
  });

  test("is not repeated with no free slot, however old", async () => {
    const w = world(0);
    expect(await w.pass(0)).not.toBeNull();
    w.ackLast();
    w.ctx.config.machines = { hq: { slots: 4 } };
    for (const step of [31, 600]) expect(await w.pass(step)).toBeNull();
    expect(w.told).toHaveLength(1);
  });

  test("is not repeated without the ack at 30 minutes when the request is unchanged", async () => {
    const w = world();
    expect(await w.pass(0)).not.toBeNull();
    expect(await w.pass(31)).toBeNull();
  });

  test("is sent again when the ready count drops", async () => {
    const w = world();
    expect(await w.pass(0)).toEqual(expect.stringContaining("3 ready"));
    w.ackLast();
    w.fake.put("A-3", "In Progress", "A-3");
    // A-4 and A-5 were named; a new card is the candidate.
    w.fake.put("A-7", "Backlog", "z");
    expect(await w.pass(5)).toEqual(expect.stringContaining("2 ready"));
  });

  test("is not sent again when a ready card is taken and replaced and the count is the same", async () => {
    const w = world();
    expect(await w.pass(0)).toEqual(expect.stringContaining("3 ready"));
    w.ackLast();
    w.clock.advance(MIN);
    w.session("eng-A-3", "eng:A-3", "engineer", "A-3");
    w.fake.put("A-6", "Todo", "A-6");
    w.fake.put("A-7", "Backlog", "z");
    // The state is the ready count: the same count is the same state.
    expect(await w.pass(5)).toBeNull();
  });

  test("is not repeated at 30 minutes when the request is unchanged after an ack", async () => {
    const w = world();
    expect(await w.pass(0)).not.toBeNull();
    w.ackLast();
    expect(await w.pass(31)).toBeNull();
  });
});

describe("a ready card that cannot start", () => {
  const gated = (w: ReturnType<typeof world>, id: string) =>
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: `eng:${id}`,
      to: "owner",
      text: "apply?",
      card_id: id,
    });

  test("an owner-gated card does not count toward the floor", async () => {
    const w = world(0);
    w.fake.put("A-1", "Todo", "A-1");
    gated(w, "A-1");
    expect(await w.pass(0)).toEqual(expect.stringContaining("0 ready"));
  });

  test("a parked card does not count toward the floor", async () => {
    const w = world(0);
    w.fake.put("A-1", "Todo", "A-1");
    w.store.appendEvent("card.parked", { card: "A-1", project: "p", reason: "wait" });
    expect(await w.pass(0)).toEqual(expect.stringContaining("0 ready"));
  });

  test("a card with an open blocker does not count toward the floor", async () => {
    const w = world(0);
    w.fake.put("A-9", "Backlog", "dep");
    w.fake.put("A-1", "Todo", "A-1", "", { blockedByCards: ["A-9"] });
    expect(await w.pass(0)).toEqual(expect.stringContaining("0 ready"));
  });

  test("a card whose Engineer ended blocked with no dependency does not count", async () => {
    const w = world(0);
    w.fake.put("A-1", "Todo", "A-1");
    w.session("eng-A-1", "eng:A-1", "engineer", "A-1");
    w.store.recordSessionExit("eng-A-1", "blocked");
    expect(await w.pass(0)).toEqual(expect.stringContaining("0 ready"));
  });
});
