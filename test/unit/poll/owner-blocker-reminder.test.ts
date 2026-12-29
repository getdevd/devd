import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;

const load = async () => {
  const mod = await import("../../../src/poll/owner-push.ts");
  expect(mod.pushOwnerMessages).toBeDefined();
  return mod;
};

function world(reminderMinutes?: number) {
  const dir = tempDir();
  const clock = new FakeClock(START);
  const path = join(dir, "devd.db");
  const open = () => {
    const o = Store.open(path, clock);
    if (!o.ok) throw new Error(o.error.kind);
    return o.value;
  };
  const store = open();
  const file = join(dir, "push.json");
  writeFileSync(file, JSON.stringify({ token: "t", chat_id: "c" }));
  mkdirSync(join(dir, "locks"));
  store.insertSession({
    session_id: "em1",
    name: "em1",
    role: "em",
    card_id: null,
    project: null,
    machine: "local",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: START,
  });
  store.insertSession({
    session_id: "e1",
    name: "e1",
    role: "engineer",
    card_id: "A-1",
    project: null,
    machine: "local",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: START,
  });
  store.recordSessionExit("e1", "blocked");
  const sent: { text: string; replyTo?: number }[] = [];
  const depsFor = (s: Store) => ({
    store: s,
    clock,
    config: {
      owner_push: {
        transport_url: "http://owner.test",
        ...(reminderMinutes === undefined ? {} : { blocker_reminder_minutes: reminderMinutes }),
      },
    },
    env: {},
    transport: sendOnly(async ({ text, replyTo }: { text: string; replyTo?: number }) => {
      sent.push(replyTo === undefined ? { text } : { text, replyTo });
      return ok(900 + sent.length);
    }),
    lockDir: join(dir, "locks"),
    warn: () => {},
  });
  const ask = () =>
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em1",
      to: "owner",
      text: "BLOCKED: A-1 needs a key\nmore",
    });
  return { store, open, depsFor, sent, clock, ask };
}

describe("blocker reminder config", () => {
  test("accepts 5 and larger integers, rejects 4 and fractions, defaults to 120", async () => {
    const mod = await import("../../../src/core/config.ts");
    const blockerReminderMinutes = mod.blockerReminderMinutes;
    expect(blockerReminderMinutes).toBeDefined();
    const parse = (m: unknown) =>
      Config.safeParse({ claude_model: "m", owner_push: { blocker_reminder_minutes: m } }).success;
    expect(parse(5)).toBe(true);
    expect(parse(300)).toBe(true);
    expect(parse(4)).toBe(false);
    expect(parse(5.5)).toBe(false);
    expect(blockerReminderMinutes({})).toBe(120);
    expect(blockerReminderMinutes({ owner_push: { blocker_reminder_minutes: 30 } })).toBe(30);
  });

  test("devd config set stores 30", async () => {
    const home = homeWith({ claude_model: "m" });
    const r = await run(["config", "set", "owner_push.blocker_reminder_minutes", "30"], {
      home,
      clock: new FakeClock(START),
      env: { DEVD_ROLE: "tl" },
    });
    expect(r.code).toBe(0);
    const saved = JSON.parse(readFileSync(join(home, ".devd", "config.json"), "utf8"));
    expect(saved.owner_push.blocker_reminder_minutes).toBe(30);
  });
});

describe("blocker reminder", () => {
  test("none before the interval, one after, with the age from the original push", async () => {
    const { pushOwnerMessages } = await load();
    const w = world(30);
    await pushOwnerMessages(w.depsFor(w.store));
    w.ask();
    await pushOwnerMessages(w.depsFor(w.store));
    w.clock.advance(29 * MIN);
    await pushOwnerMessages(w.depsFor(w.store));
    expect(w.sent).toHaveLength(1);
    w.clock.advance(1 * MIN);
    await pushOwnerMessages(w.depsFor(w.store));
    await pushOwnerMessages(w.depsFor(w.store));
    expect(w.sent.slice(1)).toEqual([
      { text: "still blocked, 30m: BLOCKED: A-1 needs a key", replyTo: 901 },
    ]);
  });

  test("the second reminder is one interval later and counts two intervals", async () => {
    const { pushOwnerMessages } = await load();
    const w = world(30);
    await pushOwnerMessages(w.depsFor(w.store));
    w.ask();
    await pushOwnerMessages(w.depsFor(w.store));
    w.clock.advance(30 * MIN);
    await pushOwnerMessages(w.depsFor(w.store));
    w.clock.advance(29 * MIN);
    await pushOwnerMessages(w.depsFor(w.store));
    expect(w.sent).toHaveLength(2);
    w.clock.advance(1 * MIN);
    await pushOwnerMessages(w.depsFor(w.store));
    expect(w.sent.map((s) => s.text).slice(1)).toEqual([
      "still blocked, 30m: BLOCKED: A-1 needs a key",
      "still blocked, 1h: BLOCKED: A-1 needs a key",
    ]);
    expect(w.sent[2]?.replyTo).toBe(901);
  });

  test("a cleared blocker gets none; a restart neither repeats nor loses a reminder", async () => {
    const { pushOwnerMessages } = await load();
    const w = world(30);
    await pushOwnerMessages(w.depsFor(w.store));
    w.ask();
    await pushOwnerMessages(w.depsFor(w.store));
    w.clock.advance(30 * MIN);
    await pushOwnerMessages(w.depsFor(w.open()));
    await pushOwnerMessages(w.depsFor(w.open()));
    expect(w.sent).toHaveLength(2);
    w.clock.advance(30 * MIN);
    w.store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em1",
      text: "ok",
    });
    await pushOwnerMessages(w.depsFor(w.open()));
    expect(w.sent.map((s) => s.text)).not.toContain("still blocked, 1h: BLOCKED: A-1 needs a key");
    expect(w.sent[2]?.text).toBe("cleared: BLOCKED: A-1 needs a key");
    w.clock.advance(120 * MIN);
    await pushOwnerMessages(w.depsFor(w.open()));
    expect(w.sent).toHaveLength(3);
  });
});
