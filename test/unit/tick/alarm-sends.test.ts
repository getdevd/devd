/** Each alarm of devd stores its message with one `alarm.state` event, and ends its state when its condition ends. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type MessageRow, Store } from "../../../src/core/store.ts";
import { checkDisk } from "../../../src/poll/disk-check.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { tellStalledVerifies } from "../../../src/sessions/stalled-verify.ts";
import { openOwnerRequests } from "../../../src/tick/owner-reminder.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The `alarm.state` events of one kind and subject, oldest first. */
const alarmEvents = (store: Store, kind: string, subject?: string) =>
  store
    .eventsOfKind("alarm.state")
    .filter((e) => e.data.kind === kind && (subject === undefined || e.data.subject === subject));

/** The stored messages of one kind, oldest first: those an alarm event names, or those to `to`. */
function messagesOfKind(store: Store, kind: string, to?: string): MessageRow[] {
  const rows =
    to === undefined
      ? alarmEvents(store, kind).map((e) => store.getMessage(Number(e.data.message)))
      : store.messagesOf([to]);
  // The alarm kind is the name a kind had before it was split into one kind per role.
  return rows.filter(
    (m): m is MessageRow =>
      m !== null &&
      (m.message_kind === kind ||
        m.message_kind === `${kind}-lead` ||
        m.message_kind === `${kind}-em`),
  );
}

const GIB = 2 ** 30;
const MIN = 60_000;
function openStore(clock: FakeClock): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

describe("the HQ disk notice", () => {
  const check = (store: Store, free: number) =>
    checkDisk({ store, home: "/h", freeDiskBytes: () => free, warn: () => {} });

  test("low, good, low: one message each time it falls, a cleared event at the good reading", () => {
    const store = openStore(new FakeClock(1_000_000));
    check(store, 4 * GIB);
    check(store, 3 * GIB);
    check(store, 50 * GIB);
    check(store, 4 * GIB);
    const events = alarmEvents(store, "disk-low", "hq");
    expect(events.map((e) => (e.data.cleared === true ? "cleared" : e.data.state))).toEqual([
      "low",
      "cleared",
      "low",
    ]);
    const messages = messagesOfKind(store, "disk-low");
    expect(messages).toHaveLength(2);
    expect(events.filter((e) => e.data.cleared !== true).map((e) => e.data.message)).toEqual(
      messages.map((m) => m.id),
    );
  });

  test("the notice is BLOCKED with owner_must_clear, and the owner reminder lists it as open", () => {
    const store = openStore(new FakeClock(1_000_000));
    check(store, 4 * GIB);
    const [m] = messagesOfKind(store, "disk-low");
    expect(m?.text.startsWith("BLOCKED:")).toBe(true);
    const flag = store
      .eventsOfKind("owner.push-class")
      .find((e) => e.data.message === m?.id || e.data.id === m?.id);
    expect(flag?.data.class).toBe("BLOCKED");
    expect(flag?.data.owner_must_clear).toBe(true);
    expect(openOwnerRequests(store).map((r) => r.id)).toContain(m?.id ?? -1);
  });
});

describe("the worker disk notice", () => {
  test("warning, warning, critical, critical, good, warning sends 3 messages and clears at good", async () => {
    const { diskUse } = await import("../../../src/tick/disk-use.ts");
    const { newTally } = await import("../../../src/tick/pass.ts");
    const clock = new FakeClock(1_800_000_000_000);
    const store = openStore(clock);
    const reading: { v: { percent: number; availableBytes: number } } = {
      v: { percent: 50, availableBytes: 50 * GIB },
    };
    const never = async (): Promise<never> => {
      throw new Error("no such call");
    };
    const ctx: TickCtx = {
      tracker: fakeFactory({}).factory,
      config: {
        machines: {
          a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } },
        },
      },
      env: {},
      store,
      unlocked: <T>(body: () => Promise<T>) => body(),
      lockLost: null,
      life: { store, clock, runner: new StubRunner(), lockDir: tempDir(), rolesDir: tempDir() },
      version: "0",
      seams: {
        scan: never,
        raiseCap: never,
        spawn: never,
        worker: { live: never, stopUnit: never, diskUse: async () => reading.v },
      },
      escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
      tell: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    const warning = { percent: 80, availableBytes: 20 * GIB };
    const critical = { percent: 90, availableBytes: 5 * GIB };
    const good = { percent: 50, availableBytes: 50 * GIB };
    for (const v of [warning, warning, critical, critical, good, warning]) {
      reading.v = v;
      await diskUse(ctx, "p");
    }
    const events = alarmEvents(store, "worker-disk-full", "a");
    expect(events.map((e) => (e.data.cleared === true ? "cleared" : e.data.state))).toEqual([
      "warning",
      "critical",
      "cleared",
      "warning",
    ]);
    expect(messagesOfKind(store, "worker-disk-full", "em")).toHaveLength(3);
  });
});

describe("held conditions over 48 hours", () => {
  test("a worker disk warning and a stalled session send one message each, passes every 5 minutes", async () => {
    const { diskUse } = await import("../../../src/tick/disk-use.ts");
    const { newTally } = await import("../../../src/tick/pass.ts");
    for (const ack of [false, true]) {
      const clock = new FakeClock(1_800_000_000_000);
      const store = openStore(clock);
      store.insertSession({
        session_id: "e1",
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/r",
        status: "running",
        started_at: clock.now(),
      });
      const never = async (): Promise<never> => {
        throw new Error("no such call");
      };
      const reading = { percent: 80, availableBytes: 20 * GIB };
      const ctx: TickCtx = {
        tracker: fakeFactory({}).factory,
        config: {
          machines: {
            a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } },
          },
        },
        env: {},
        store,
        unlocked: (body) => body(),
        lockLost: null,
        life: { store, clock, runner: new StubRunner(), lockDir: tempDir(), rolesDir: tempDir() },
        version: "0",
        seams: {
          scan: never,
          raiseCap: never,
          spawn: never,
          worker: { live: never, stopUnit: never, diskUse: async () => reading },
        },
        escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
        tell: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
        tally: newTally(),
        resumed: { landed: false },
        failed: false,
      };
      const runner = new StubRunner();
      runner.idle = async (_s: SessionRef) => ok<number | null>(600);
      const deps = { store, runner, clock, lockDir: tempDir() };
      await diskUse(ctx, "p");
      await tellStalledVerifies(deps, () => false);
      if (ack)
        for (const m of [
          ...messagesOfKind(store, "worker-disk-full", "em"),
          ...messagesOfKind(store, "verify-stalled", "tl:p"),
        ])
          store.ackMessages([m.id], [m.to_addr]);
      for (let i = 0; i < (48 * 60) / 5; i++) {
        clock.advance(5 * MIN);
        await diskUse(ctx, "p");
        await tellStalledVerifies(deps, () => false);
      }
      expect(messagesOfKind(store, "worker-disk-full", "em")).toHaveLength(1);
      expect(messagesOfKind(store, "verify-stalled", "tl:p")).toHaveLength(1);
      expect(reading.availableBytes < 30 * GIB).toBe(true);
    }
  });
});

describe("verify-stalled", () => {
  test("one message in 50 passes; activity writes a cleared event; a new stall sends one more", async () => {
    const clock = new FakeClock(1_800_000_000_000);
    const store = openStore(clock);
    store.insertSession({
      session_id: "e1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: clock.now(),
    });
    const idle = { s: 600 };
    const runner = new StubRunner();
    runner.idle = async (_s: SessionRef) => ok<number | null>(idle.s);
    const deps = { store, runner, clock, lockDir: tempDir() };
    for (let i = 0; i < 50; i++) {
      await tellStalledVerifies(deps, () => false);
      clock.advance(5 * MIN);
    }
    expect(messagesOfKind(store, "verify-stalled", "tl:p")).toHaveLength(1);
    idle.s = 10;
    await tellStalledVerifies(deps, () => false);
    expect(alarmEvents(store, "verify-stalled", "e1").at(-1)?.data.cleared).toBe(true);
    idle.s = 600;
    await tellStalledVerifies(deps, () => false);
    expect(messagesOfKind(store, "verify-stalled", "tl:p")).toHaveLength(2);
    expect(err<SessionError>({ kind: "idle-failed", detail: "" }).ok).toBe(false);
  });
});
