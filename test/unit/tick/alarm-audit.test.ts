/** An audit finding is sent when its state is new, and not because its message aged, was acked or was closed. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { type MessageRow, Store } from "../../../src/core/store.ts";
import { type AuditCtx, runAudit } from "../../../src/tick/audit.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally } from "../../../src/tick/pass.ts";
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

const START = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const ENG = "00000000-0000-4000-8000-0000000000e1";

/** One Engineer with no project (its findings are messages) and a pane that can change. */
function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const pane = { moving: false };
  class PaneRunner extends StubRunner {
    override async pane() {
      return ok(pane.moving ? `pane ${clock.now()}\n` : "idle prompt\n");
    }
  }
  store.insertSession({
    session_id: ENG,
    name: "eng:e1",
    role: "engineer",
    card_id: "A-1",
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: clock.now(),
  });
  const ctx: AuditCtx = {
    store,
    config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
    life: { clock, runner: new PaneRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    calls: new TickCalls(clock),
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const pass = () => runAudit({ ...ctx, calls: new TickCalls(clock) });
  const events = (kind: string, subject: string) => alarmEvents(store, kind, subject);
  return { clock, store, pane, pass, events };
}

describe("audit alarm", () => {
  for (const ack of [false, true])
    test(`a finding of the 6 hour kind, ${ack ? "acked" : "open"}: 300 passes over 13 hours send one message`, async () => {
      const w = world();
      w.store.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "why" });
      w.store.recordSessionExit(ENG, null);
      const blocked = () => messagesOfKind(w.store, "audit-blocked-no-ask");
      w.clock.advance(31 * MIN);
      await w.pass();
      const [first] = blocked();
      expect(first).toBeDefined();
      if (ack && first !== undefined) expect(w.store.ackMessages([first.id], ["em"]).ok).toBe(true);
      for (let i = 0; i < 300; i++) {
        w.clock.advance(Math.floor((13 * HOUR) / 300));
        await w.pass();
      }
      expect(blocked()).toHaveLength(1);
      expect(w.events("audit-blocked-no-ask", `blocked-no-ask:${ENG}`)).toHaveLength(1);
    });

  test("a block reason that changes is a new state and sends one more, open or acked", async () => {
    for (const ack of [false, true]) {
      const w = world();
      w.store.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "why" });
      w.store.recordSessionExit(ENG, null);
      const blocked = () => messagesOfKind(w.store, "audit-blocked-no-ask");
      w.clock.advance(31 * MIN);
      await w.pass();
      const [first] = blocked();
      expect(first).toBeDefined();
      if (ack && first !== undefined) expect(w.store.ackMessages([first.id], ["em"]).ok).toBe(true);
      w.clock.advance(7 * HOUR);
      await w.pass();
      expect(blocked()).toHaveLength(1);
      w.store.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "other" });
      await w.pass();
      expect(blocked()).toHaveLength(2);
    }
  });

  test("an unanswered ask, acked, with a pass every minute of its window, sends one message", async () => {
    const w = world();
    const id = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "q",
      acked: true,
    });
    const asks = () => messagesOfKind(w.store, "audit-ask-unanswered");
    for (let m = 0; m < 30; m++) {
      w.clock.advance(MIN);
      await w.pass();
      if (m === 8) {
        const [first] = asks();
        if (first !== undefined) expect(w.store.ackMessages([first.id], ["em"]).ok).toBe(true);
      }
    }
    expect(
      w
        .events("audit-ask-unanswered", `ask-unanswered:${id}`)
        .filter((e) => e.data.cleared !== true),
    ).toHaveLength(1);
    expect(asks()).toHaveLength(1);
  });
});
