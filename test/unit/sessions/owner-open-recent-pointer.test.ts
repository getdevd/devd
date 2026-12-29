import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const END = 1000 * HOUR;
const POINTER = "message.pointer-pushed";
const EM = "s-em";

/** An idle live EM and a store on a fake clock; `typed` collects the pointers. */
function setup() {
  const home = homeWith({});
  const clock = new FakeClock(0);
  const path = join(home, ".devd/devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const typed: string[] = [];
  const runner = new StubRunner();
  runner.activity = async () => ok({ quiet_s: 1, tool_running: true });
  const lockDir = join(tempDir(), "locks");
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir,
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    typeInto: async (_row, text, onSubmitted) => {
      typed.push(text);
      onSubmitted?.();
      return null;
    },
  };
  store.insertSession({
    session_id: EM,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 0,
  });
  store.setIdleSince(EM, 0);
  return { store, deps, clock, typed, path, lockDir };
}
type World = ReturnType<typeof setup>;

/**
 * Adds a message to the owner that is `ageH` hours old at time END. The clock only moves
 * forward, so a test adds the oldest row first and calls `finish` before it reads.
 */
function owner(t: World, ageH: number, text = "BLOCKED: x", type: "message" | "ask" = "ask") {
  t.clock.advance(END - ageH * HOUR - t.clock.now());
  return t.store.addMessage({ kind: "session-tell", type, from: "tl:p", to: "owner", text });
}
const finish = (t: World) => t.clock.advance(END - t.clock.now());

/** One pointer pass, after the spacing between passes. */
const pass = async (t: World, deps: LifecycleDeps = t.deps) => {
  t.clock.advance(301_000);
  await recoverSessionsLocked(deps, {}, null, () => true, new Set(), true);
};
const pointed = (t: World) => t.store.eventsOfKind(POINTER).map((e) => e.data.message);

describe("the EM gets a pointer only for an open, recent message to the owner", () => {
  test("a closed row gets none and an open one gets one", async () => {
    const t = setup();
    const closed = owner(t, 1);
    t.store.settleAsk(closed);
    expect(t.store.getMessage(closed)?.closed_at).not.toBeNull();
    const open = owner(t, 1);
    finish(t);
    await pass(t);
    expect(pointed(t)).toEqual([open]);
  });

  test("a row with a reply but no ack and no closed_at gets none", async () => {
    const t = setup();
    const replied = owner(t, 1, "note", "message");
    t.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "owner",
      to: "tl:p",
      text: "ok",
      reply_to: replied,
    });
    expect(t.store.getMessage(replied)).toMatchObject({ acked_at: null, closed_at: null });
    finish(t);
    await pass(t);
    expect(pointed(t)).toEqual([]);
  });

  test("the 24 hour limit holds at its edge", async () => {
    const t = setup();
    const old = owner(t, 25);
    const recent = owner(t, 23);
    finish(t);
    await pass(t);
    expect(pointed(t)).toEqual([recent]);
    expect(pointed(t)).not.toContain(old);
  });

  test("one pointer even across a restart, and none for a row closed after it", async () => {
    const t = setup();
    const id = owner(t, 0.5);
    finish(t);
    await pass(t);
    await pass(t);
    t.store.close();
    const again = Store.open(t.path, t.clock);
    if (!again.ok) throw new Error(again.error.kind);
    const deps = { ...t.deps, store: again.value };
    await pass(t, deps);
    expect(again.value.eventsOfKind(POINTER).map((e) => e.data.message)).toEqual([id]);
    again.value.settleAsk(id);
    await pass(t, deps);
    expect(again.value.eventsOfKind(POINTER)).toHaveLength(1);
  });
});

describe("pendingMessages with openRecentOwner", () => {
  test("returns only the open recent owner row", () => {
    const t = setup();
    const old = owner(t, 25);
    const closed = owner(t, 2);
    t.store.settleAsk(closed);
    const replied = owner(t, 1, "note", "message");
    t.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "owner",
      to: "tl:p",
      text: "ok",
      reply_to: replied,
    });
    const open = owner(t, 1);
    finish(t);
    const ids = (strict: boolean) =>
      t.store.pendingMessages(["owner"], strict ? { openRecentOwner: true } : {}).map((m) => m.id);
    expect(ids(true)).toEqual([open]);
    expect(ids(false)).toEqual([old, closed, replied, open]);
  });
});

describe("the first takeover", () => {
  const poll = (t: World) =>
    pushOwnerMessages({
      store: t.store,
      clock: t.clock,
      config: {},
      env: {},
      lockDir: t.lockDir,
      warn: () => {},
    });

  test("300 old rows and one recent: one backlog row, one pointer for the recent row", async () => {
    const t = setup();
    const olds = Array.from({ length: 300 }, (_, i) => owner(t, 400 - i, `BLOCKED: old ${i}`));
    const recent = owner(t, 1);
    finish(t);
    await poll(t);
    const backlog = t.store
      .messagesOf(["em"])
      .filter((m) => m.from_addr === "poll" && m.text.startsWith("backlog:"));
    expect(backlog).toHaveLength(1);
    expect(backlog[0]?.text).toContain(
      `backlog: 301 earlier messages to the owner are unacknowledged (ids ${olds[0]} to ${recent})`,
    );
    for (let i = 0; i < 3; i++) await pass(t);
    const ours = new Set<unknown>([recent, ...olds]);
    const named = pointed(t).filter((m) => ours.has(m));
    expect(named).toEqual([recent]);
  });

  test("the backlog count and range leave out closed and replied rows", async () => {
    const t = setup();
    const a = owner(t, 103, "BLOCKED: a", "message");
    const replied = owner(t, 102, "note", "message");
    t.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "owner",
      to: "tl:p",
      text: "ok",
      reply_to: replied,
    });
    const closed = owner(t, 101, "BLOCKED: b");
    t.store.settleAsk(closed);
    const b = owner(t, 100, "BLOCKED: c", "message");
    finish(t);
    await poll(t);
    const text = t.store.messagesOf(["em"]).find((m) => m.text.startsWith("backlog:"))?.text;
    expect(text).toContain(
      `backlog: 2 earlier messages to the owner are unacknowledged (ids ${a} to ${b})`,
    );
  });
});
