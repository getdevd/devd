/** The eligibility of the audit's store checks: how long each must hold before it is a finding. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { ReadyCtx } from "../../../src/tick/audit.ts";
import { auditBoard } from "../../helpers/audit-board.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loads the audit inside the test, so a base without it fails by assertion. */
async function audit() {
  const mod = await import("../../../src/tick/audit.ts").catch(() => null);
  expect(mod?.runAudit).toBeDefined();
  if (mod === null) throw new Error("no audit module");
  // A check passes when it finds nothing.
  return {
    noEngineers: async (w: { ctx: ReadyCtx }, now: number) =>
      (await mod.readyNoEngineer(w.ctx, now)) === null,
    blockedNoAsk: (store: Store, now: number) => mod.blockedNoAsk(store, now).length === 0,
    staleMessage: (store: Store, now: number) => mod.staleMessage(store, now).length === 0,
    auditState: mod.auditState,
  };
}

const START = 1_800_000_000_000;
const MIN = 60_000;
const ENG = "00000000-0000-4000-8000-0000000000e1";

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const advance = (ms: number) => clock.advance(ms);
  const board = auditBoard(store);
  // The check reads only the store, the config, the tracker and the clock.
  const ctx: ReadyCtx = {
    store,
    config: Config.parse({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r/o/p", connection: "c" } },
      tick: { auto_spawn: true },
    }),
    env: board.env,
    tracker: board.factory,
    life: { clock },
  };
  const todo = () => {
    board.put("A-1");
    board.stored("A-1");
  };
  const engineer = (id = ENG, card = "A-1") =>
    store.insertSession({
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
  const block = (card = "A-1", id = ENG) => {
    store.appendEvent("card.blocked", { card, session: id, reason: "why" });
    store.recordSessionExit(id, null);
  };
  return { store, advance, todo, engineer, block, clock, ctx, board };
}

describe("no-engineers", () => {
  test("passes just under 10 minutes, fails at 10", async () => {
    const { noEngineers } = await audit();
    const w = world();
    w.todo();
    expect(await noEngineers(w, w.clock.now())).toBe(true);
    w.advance(10 * MIN - 1);
    expect(await noEngineers(w, w.clock.now())).toBe(true);
    w.advance(1);
    expect(await noEngineers(w, w.clock.now())).toBe(false);
  });

  test("restarts its 10 minutes after a running Engineer appears and goes", async () => {
    const { auditState, noEngineers } = await audit();
    const w = world();
    w.todo();
    await noEngineers(w, w.clock.now());
    w.advance(9 * MIN);
    w.engineer(ENG, "B-1"); // an Engineer of another card: A-1 stays free to start
    expect(await noEngineers(w, w.clock.now())).toBe(true);
    expect(auditState(w.store, "no-engineers").since).toBeNull();
    w.store.recordSessionExit(ENG, "done");
    w.advance(MIN);
    expect(await noEngineers(w, w.clock.now())).toBe(true);
    w.advance(10 * MIN - 1);
    expect(await noEngineers(w, w.clock.now())).toBe(true);
    w.advance(1);
    expect(await noEngineers(w, w.clock.now())).toBe(false);
  });

  test("a blocked Engineer counts as present, and no ready card passes", async () => {
    const { noEngineers } = await audit();
    const w = world();
    expect(await noEngineers(w, w.clock.now())).toBe(true);
    w.todo();
    w.engineer();
    w.block();
    await noEngineers(w, w.clock.now());
    w.advance(20 * MIN);
    expect(await noEngineers(w, w.clock.now())).toBe(true);
  });
});

describe("blocked-no-ask", () => {
  type W = ReturnType<typeof world>;
  /** An ask from the session, noted in the event log as `devd stuck` and `devd ask` do. */
  const ask = (w: W, from = ENG) => {
    const id = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from,
      to: "tl:p",
      text: "q",
    });
    w.store.noteEngineerAsk(id);
    return id;
  };
  const blocked = (withAsk: boolean) => {
    const w = world();
    w.engineer();
    if (withAsk) ask(w);
    w.block();
    return w;
  };

  test("reads asks for multiple blocked sessions in one query", async () => {
    const { blockedNoAsk } = await import("../../../src/tick/audit.ts");
    const w = world();
    const other = "00000000-0000-4000-8000-0000000000e2";
    w.engineer();
    w.engineer(other, "B-2");
    w.block();
    w.block("B-2", other);
    ask(w, other);
    w.advance(30 * MIN);
    const original = w.store.openAsksFrom.bind(w.store);
    let calls = 0;
    w.store.openAsksFrom = (addresses) => {
      calls++;
      return original(addresses);
    };
    expect(blockedNoAsk(w.store, w.clock.now()).map((row) => row.session_id)).toEqual([ENG]);
    expect(calls).toBe(1);
  });

  test("passes just under 30 minutes, fails at 30", async () => {
    const { blockedNoAsk } = await audit();
    const w = blocked(false);
    w.advance(30 * MIN - 1);
    expect(blockedNoAsk(w.store, w.clock.now())).toBe(true);
    w.advance(1);
    expect(blockedNoAsk(w.store, w.clock.now())).toBe(false);
  });

  test("an ask for another card, or an answered one, does not clear it", async () => {
    const { blockedNoAsk } = await audit();
    const w = world();
    w.engineer();
    const other = "00000000-0000-4000-8000-0000000000e2";
    w.engineer(other, "B-2");
    ask(w, other);
    const closed = ask(w);
    w.store.addMessage({ kind: "session-tell", type: "message", from: "tl:p", to: ENG, text: "a" });
    w.block();
    expect(closed).toBeGreaterThan(0);
    w.advance(30 * MIN);
    expect(blockedNoAsk(w.store, w.clock.now())).toBe(false);
  });

  test("a matching open ask for the same block clears it", async () => {
    const { blockedNoAsk } = await audit();
    const w = blocked(true);
    w.advance(30 * MIN);
    expect(blockedNoAsk(w.store, w.clock.now())).toBe(true);
  });

  test("an ask of the previous block does not clear the next block, in one millisecond", async () => {
    const { blockedNoAsk } = await audit();
    const w = blocked(true);
    w.store.markSessionResumed(ENG);
    w.block();
    w.advance(30 * MIN);
    expect(blockedNoAsk(w.store, w.clock.now())).toBe(false);
  });

  test("an ask sent after the previous block but before the resume does not clear the next block", async () => {
    const { blockedNoAsk } = await audit();
    const w = blocked(false);
    ask(w);
    w.store.markSessionResumed(ENG);
    w.block();
    w.advance(30 * MIN);
    expect(blockedNoAsk(w.store, w.clock.now())).toBe(false);
  });

  test("an open ask stored without an ask.sent event counts, within the resume boundary", async () => {
    const { blockedNoAsk } = await audit();
    const old = blocked(false);
    old.store.addMessage({ kind: "session-ask", type: "ask", from: ENG, to: "tl:p", text: "q" });
    old.advance(30 * MIN);
    expect(blockedNoAsk(old.store, old.clock.now())).toBe(true);
    const w = blocked(false);
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ENG,
      to: "tl:p",
      text: "before",
    });
    w.advance(MIN);
    w.store.markSessionResumed(ENG);
    w.advance(MIN);
    w.block();
    w.advance(30 * MIN);
    expect(blockedNoAsk(w.store, w.clock.now())).toBe(false);
  });

  test("a legacy ask in the same millisecond as the resume does not clear the next block", async () => {
    const { blockedNoAsk } = await audit();
    const w = blocked(false);
    w.advance(MIN);
    w.store.addMessage({ kind: "session-ask", type: "ask", from: ENG, to: "tl:p", text: "old" });
    w.store.markSessionResumed(ENG);
    w.block();
    w.advance(30 * MIN);
    expect(blockedNoAsk(w.store, w.clock.now())).toBe(false);
  });

  test("an ask made after the resume clears the next block, in one millisecond", async () => {
    const { blockedNoAsk } = await audit();
    const w = blocked(true);
    w.store.markSessionResumed(ENG);
    ask(w);
    w.block();
    w.advance(30 * MIN);
    expect(blockedNoAsk(w.store, w.clock.now())).toBe(true);
  });

  test("a resumed Engineer clears it", async () => {
    const { blockedNoAsk } = await audit();
    const w = blocked(false);
    w.store.markSessionResumed(ENG);
    w.advance(30 * MIN);
    expect(blockedNoAsk(w.store, w.clock.now())).toBe(true);
  });
});

describe("stale-message", () => {
  test("passes just under 30 minutes, fails at 30, for the EM and a TL", async () => {
    const { staleMessage } = await audit();
    for (const to of ["em", "tl:p"]) {
      const w = world();
      w.store.addMessage({ kind: "owner-line", type: "message", from: "owner", to, text: "x" });
      w.advance(30 * MIN - 1);
      expect(staleMessage(w.store, w.clock.now())).toBe(true);
      w.advance(1);
      expect(staleMessage(w.store, w.clock.now())).toBe(false);
    }
  });

  test("a message to the session id of an exited EM still counts", async () => {
    const { staleMessage } = await audit();
    const w = world();
    const id = "00000000-0000-4000-8000-0000000000f1";
    w.store.insertSession({
      session_id: id,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: w.clock.now(),
    });
    w.store.recordSessionExit(id, "stop");
    w.store.addMessage({ kind: "session-tell", type: "message", from: "x", to: id, text: "x" });
    w.advance(30 * MIN);
    expect(staleMessage(w.store, w.clock.now())).toBe(false);
  });

  test("an ask that an auto reply settled still counts while unacked", async () => {
    const { staleMessage } = await audit();
    const w = world();
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:p",
      text: "q",
    });
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "auto:tl:p",
      to: "eng:A-1",
      text: "a",
    });
    w.advance(30 * MIN - 1);
    expect(staleMessage(w.store, w.clock.now())).toBe(true);
    w.advance(1);
    expect(staleMessage(w.store, w.clock.now())).toBe(false);
  });

  test("a message that delivery has expired stops the finding; an ask of the same age keeps it", async () => {
    const { staleMessage } = await audit();
    const HOUR = 60 * MIN;
    const w = world();
    w.store.addMessage({ kind: "session-tell", type: "message", from: "x", to: "em", text: "x" });
    w.advance(24 * HOUR - 1);
    expect(w.store.pendingMessages(["em"])).toHaveLength(1);
    expect(staleMessage(w.store, w.clock.now())).toBe(false);
    w.advance(1);
    expect(w.store.pendingMessages(["em"])).toHaveLength(0);
    expect(staleMessage(w.store, w.clock.now())).toBe(true);
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:p",
      text: "q",
    });
    w.advance(25 * HOUR);
    expect(staleMessage(w.store, w.clock.now())).toBe(false);
  });

  test("a replaced poll message does not count; a reply older than 24 hours does", async () => {
    const { staleMessage } = await audit();
    const w = world();
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "tl:p",
      text: "card ready",
    });
    w.advance(31 * MIN);
    expect(staleMessage(w.store, w.clock.now())).toBe(false);
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "tl:p",
      text: "card ready",
    });
    expect(staleMessage(w.store, w.clock.now())).toBe(true);
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "eng:A-1",
      text: "q",
      acked: true,
    });
    w.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "eng:A-1",
      to: "em",
      text: "a",
      reply_to: ask,
    });
    w.advance(25 * 60 * MIN);
    expect(w.store.pendingMessages(["em"])).toHaveLength(1);
    expect(staleMessage(w.store, w.clock.now())).toBe(false);
  });

  test("an acked message or a message to another recipient does not trigger it", async () => {
    const { staleMessage } = await audit();
    const w = world();
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "x",
      to: "em",
      text: "x",
      acked: true,
    });
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "x",
      to: "eng:A-1",
      text: "x",
    });
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "x",
      to: "owner",
      text: "x",
    });
    w.advance(60 * MIN);
    expect(staleMessage(w.store, w.clock.now())).toBe(true);
  });
});
