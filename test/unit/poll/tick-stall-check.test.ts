import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import * as stage from "../../../src/poll/tick-stage.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

function checkTickStall(...args: Parameters<typeof stage.checkTickStall>): boolean {
  expect(typeof stage.checkTickStall).toBe("function");
  return stage.checkTickStall(...args);
}

function world() {
  const clock = new FakeClock(T0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const alarms = () => store.messagesOf(["poll"]).filter((m) => m.message_kind === "tick-stale");
  return { clock, store, alarms };
}

describe("checkTickStall", () => {
  test("alarms once at 16 minutes, clears on a new tick.run, alarms again later", () => {
    const { clock, store, alarms } = world();
    store.appendEvent("tick.run", {});
    clock.advance(14 * MIN);
    expect(checkTickStall(store, clock)).toBe(false);
    expect(alarms()).toHaveLength(0);
    clock.advance(2 * MIN);
    expect(checkTickStall(store, clock)).toBe(true);
    expect(alarms()).toHaveLength(1);
    clock.advance(14 * MIN);
    expect(checkTickStall(store, clock)).toBe(false);
    expect(alarms()).toHaveLength(1);
    store.appendEvent("tick.run", {});
    clock.advance(10 * MIN);
    expect(checkTickStall(store, clock)).toBe(false);
    clock.advance(6 * MIN);
    expect(checkTickStall(store, clock)).toBe(true);
    expect(alarms()).toHaveLength(2);
    store.close();
  });

  test("a store with no tick.run raises no alarm; the text holds no secret", () => {
    const { clock, store, alarms } = world();
    clock.advance(60 * MIN);
    expect(checkTickStall(store, clock)).toBe(false);
    store.appendEvent("tick.beat", {});
    clock.advance(60 * MIN);
    expect(checkTickStall(store, clock)).toBe(false);
    store.appendEvent("tick.run", {});
    clock.advance(16 * MIN);
    checkTickStall(store, clock);
    const [m] = alarms();
    expect(m?.text).toMatch(/^BLOCKED: devd tick has not finished a pass for 16 minutes/);
    expect(m?.text).not.toMatch(/key|token|secret|password/i);
    store.close();
  });
});
