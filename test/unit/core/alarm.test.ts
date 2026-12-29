/** `sendAlarm` sends when the state of a subject is new and never because of age. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type AlarmMessage, clearAlarm, sendAlarm } from "../../../src/core/alarm.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The `alarm.state` events of one kind and subject, oldest first. */
const alarmEvents = (store: Store, kind: string, subject?: string) =>
  store
    .eventsOfKind("alarm.state")
    .filter((e) => e.data.kind === kind && (subject === undefined || e.data.subject === subject));

const HOUR = 3_600_000;

function world() {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const message = (to: string, text = "x"): AlarmMessage => ({
    kind: to.startsWith("tl:") ? "tick-flag-lead" : "tick-flag-em",
    type: "message",
    from: "devd",
    to,
    text,
  });
  return { clock, store, message };
}

describe("sendAlarm", () => {
  test("the same state is sent once, at any age; a new state again; a clear starts over", () => {
    const { clock, store, message } = world();
    const key = { kind: "ready-low", subject: "p", state: "2" };
    const first = sendAlarm(store, key, message("em"));
    expect(first).not.toBeNull();
    clock.advance(48 * HOUR);
    expect(sendAlarm(store, key, message("em"))).toBeNull();
    expect(store.messagesOf(["em"])).toHaveLength(1);
    const events = alarmEvents(store, "ready-low", "p");
    expect(events).toHaveLength(1);
    expect(events[0]?.data.message).toBe(first);
    expect(events[0]?.data.state).toBe("2");

    expect(sendAlarm(store, { ...key, state: "1" }, message("em"))).not.toBeNull();
    expect(store.messagesOf(["em"])).toHaveLength(2);

    clearAlarm(store, "ready-low", "p");
    expect(alarmEvents(store, "ready-low", "p").at(-1)?.data).toMatchObject({ cleared: true });
    expect(sendAlarm(store, { ...key, state: "1" }, message("em"))).not.toBeNull();
    expect(store.messagesOf(["em"])).toHaveLength(3);
  });

  test("a clear writes one event, and none when the pair is not set", () => {
    const { store, message } = world();
    clearAlarm(store, "k", "s");
    expect(alarmEvents(store, "k")).toHaveLength(0);
    sendAlarm(store, { kind: "k", subject: "s", state: "a" }, message("em"));
    clearAlarm(store, "k", "s");
    clearAlarm(store, "k", "s");
    expect(alarmEvents(store, "k")).toHaveLength(2);
  });

  test("the state text `clear` is still sent after a cleared event", () => {
    const { store, message } = world();
    const key = { kind: "k", subject: "s", state: "clear" };
    expect(sendAlarm(store, key, message("em"))).not.toBeNull();
    clearAlarm(store, "k", "s");
    expect(sendAlarm(store, key, message("em"))).not.toBeNull();
  });

  test("two subjects of one kind each get their own message", () => {
    const { store, message } = world();
    expect(sendAlarm(store, { kind: "k", subject: "a", state: "x" }, message("em"))).not.toBeNull();
    expect(sendAlarm(store, { kind: "k", subject: "b", state: "x" }, message("em"))).not.toBeNull();
    expect(store.messagesOf(["em"])).toHaveLength(2);
  });

  test("a failed write of the message writes no event, so the next pass sends it", () => {
    const { store, message } = world();
    const key = { kind: "k", subject: "s", state: "x" };
    expect(() => sendAlarm(store, key, { ...message("em"), reply_to: 9999 })).toThrow();
    expect(alarmEvents(store, "k")).toHaveLength(0);
    expect(sendAlarm(store, key, message("em"))).not.toBeNull();
  });

  test("a new recipient of the same state is not sent again: the subject is not the session", () => {
    const { store, message } = world();
    const key = { kind: "k", subject: "p", state: "x" };
    expect(sendAlarm(store, key, message("tl:p"))).not.toBeNull();
    expect(sendAlarm(store, key, message("tl-session-2"))).toBeNull();
  });
});
