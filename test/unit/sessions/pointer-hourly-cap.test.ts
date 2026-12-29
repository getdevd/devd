import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import { WAKE_AFTER_S } from "../../../src/sessions/wake.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const STEP = WAKE_AFTER_S * 1000 + 1000;
const POINTER = "message.pointer-pushed";
const EXHAUSTED = "message.pointer-exhausted";
const NAME = "eng:A-1";

function setup() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const typed: string[] = [];
  const runner = new StubRunner();
  runner.activity = async () => ok({ quiet_s: 1, tool_running: true });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    typeInto: async (_row, text, onSubmitted) => {
      typed.push(text);
      onSubmitted?.();
      return null;
    },
  };
  store.insertSession({
    session_id: "s-1",
    name: NAME,
    role: "engineer",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: NOW - 10 * HOUR,
  });
  store.setIdleSince("s-1", NOW - 1000);
  let sent = 0;
  const send = () =>
    store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: NAME,
      text: `x${++sent}`,
    });
  const pass = async () => {
    await recoverSessionsLocked(deps, {}, null, () => true, new Set(), true);
  };
  /** Records a pointer for a fresh message, acks it when `acked`, then moves the clock on. */
  const pointer = (acked: boolean, advance = STEP) => {
    const id = send();
    store.appendEvent(POINTER, { message: id });
    if (acked) store.ackMessages([id], [NAME]);
    clock.advance(advance);
    return id;
  };
  const pointed = () => store.eventsOfKind(POINTER).map((e) => e.data.message);
  return { store, clock, typed, send, pass, pointer, pointed };
}

describe("the hourly pointer cap counts only pending messages", () => {
  test("three pointers for acked messages leave room for a new message", async () => {
    const t = setup();
    const ids = [t.pointer(true), t.pointer(true), t.pointer(true)];
    const d = t.send();
    await t.pass();
    expect(t.pointed()).toEqual([...ids, d]);
  });

  test("three pointers for pending messages block a fourth", async () => {
    const t = setup();
    const ids = [t.pointer(false), t.pointer(false), t.pointer(false)];
    t.send();
    await t.pass();
    expect(t.pointed()).toEqual(ids);
    expect(t.typed).toEqual([]);
  });

  test("an acked pointer under the spacing does not hold a new message", async () => {
    const t = setup();
    const a = t.pointer(true, 1000);
    const b = t.send();
    await t.pass();
    expect(t.pointed()).toEqual([a, b]);
  });

  test("a pending pointer under the spacing holds a new message until the spacing ends", async () => {
    const t = setup();
    const a = t.pointer(false, 1000);
    t.send();
    await t.pass();
    expect(t.pointed()).toEqual([a]);
    t.clock.advance(STEP);
    await t.pass();
    // The pointer names the oldest pending message.
    expect(t.pointed()).toEqual([a, a]);
  });

  test("a newer acked pointer does not hide an older pending pointer under the spacing", async () => {
    const t = setup();
    const c = t.pointer(false, 190_000);
    const a = t.pointer(true, 10_000);
    await t.pass();
    expect(t.pointed()).toEqual([c, a]);
    t.clock.advance(101_000);
    await t.pass();
    expect(t.pointed()).toEqual([c, a, c]);
  });

  test("a message with three pointers gets no fourth and one tell", async () => {
    const t = setup();
    const a = t.send();
    for (let i = 0; i < 3; i++) {
      t.store.appendEvent(POINTER, { message: a });
      t.clock.advance(STEP);
    }
    await t.pass();
    const tells = () => t.store.eventsOfKind(EXHAUSTED).map((e) => e.data.message);
    expect(tells()).toEqual([a]);
    t.clock.advance(HOUR);
    await t.pass();
    expect(t.pointed()).toEqual([a, a, a]);
    expect(t.store.eventsOfKind(EXHAUSTED).map((e) => e.data.message)).toEqual([a]);
  });

  test("two acked and two pending pointers allow a pointer; three pending do not", async () => {
    const t = setup();
    t.pointer(true, 1000);
    t.pointer(true, 1000);
    const p1 = t.pointer(false, 1000);
    t.pointer(false, STEP);
    t.send();
    await t.pass();
    expect(t.pointed()).toHaveLength(5);
    // The pointer names the oldest pending message with fewer than three pointers.
    expect(t.pointed().at(-1)).toBe(p1);

    const u = setup();
    u.pointer(true, 1000);
    u.pointer(false, 1000);
    u.pointer(false, 1000);
    u.pointer(false, STEP);
    u.send();
    await u.pass();
    expect(u.pointed()).toHaveLength(4);
  });

  test("an acked pointer under 300 s old blocks in both four-pointer cases", async () => {
    // 2 acked + 2 pending, then 1 acked + 3 pending; the last pointer is acked and fresh.
    const cases: [number, number][] = [
      [2, 2],
      [1, 3],
    ];
    for (const [acked, pending] of cases) {
      const t = setup();
      for (let i = 0; i < pending; i++) t.pointer(false, 1000);
      for (let i = 0; i < acked - 1; i++) t.pointer(true, 1000);
      t.pointer(true, 1000);
      t.send();
      await t.pass();
      expect(t.pointed()).toHaveLength(4);
      expect(t.typed).toEqual([]);
      if (pending === 2) {
        // Only the spacing blocked it: once 300 s pass, the same state gets a pointer.
        t.clock.advance(STEP);
        await t.pass();
        expect(t.pointed()).toHaveLength(5);
      }
    }
  });
});
