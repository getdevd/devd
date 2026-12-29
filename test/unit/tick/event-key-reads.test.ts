/**
 * The audit, done-cleanup, escalation, retry-window and stale-progress rules read only the
 * events they need by key. Each gives the result the whole-history read on main gave, kept
 * here as the reference, over a long history of other kinds, and reads at most 60 rows a call.
 */

import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, EscalationLevel } from "../../../src/core/config.ts";
import { eventReadCounts, type SessionRow, Store } from "../../../src/core/store.ts";
import { cleaned, UNIT_CHECKED, UNIT_STOPPED } from "../../../src/sessions/done-cleanup.ts";
import { GONE_WINDOW_MS, pastRetryWindow } from "../../../src/sessions/lifecycle.ts";
import {
  type AuditCtx,
  auditState,
  blockedNoAsk,
  deliver,
  type Finding,
} from "../../../src/tick/audit.ts";
import { levelsFor, runsWithKey } from "../../../src/tick/escalate.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { messagesOfKind } from "../../helpers/alarm-messages.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const ENG = "00000000-0000-4000-8000-0000000000e1";
const OTHER = "00000000-0000-4000-8000-0000000000e2";
/** The most event rows one call of a rule may read. */
const MAX_ROWS = 60;
/** The rows of other kinds written for each subject, so a whole-history read is long. */
const FILLER = 600;

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  /** Writes `n` events of other kinds that name `data`'s card or session, one second apart. */
  const filler = (data: Record<string, string>, n = FILLER) => {
    store.atomically(() => {
      for (let i = 0; i < n; i++) {
        clock.advance(1000);
        store.appendEvent(i % 2 === 0 ? "tick.flag" : "card.restore-checked", {
          ...data,
          key: `f-${i}`,
        });
      }
    });
  };
  // `project: null` keeps a finding of the card a message: with a known project it is a blocker.
  const engineer = (id: string, card: string, project: string | null = "p") =>
    store.insertSession({
      session_id: id,
      name: `eng:${card}:${id.slice(-2)}`,
      role: "engineer",
      card_id: card,
      project,
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: clock.now(),
    });
  const row = (id: string): SessionRow => {
    const r = store.getSession(id);
    if (r === null) throw new Error(`no session ${id}`);
    return r;
  };
  return { clock, store, filler, engineer, row };
}

/** The event rows `fn` reads, by the process count `events_read` reports. */
function rowsOf<T>(fn: () => T): { value: T; rows: number } {
  const before = eventReadCounts().total;
  const value = fn();
  return { value, rows: eventReadCounts().total - before };
}

async function rowsOfAsync<T>(fn: () => Promise<T>): Promise<{ value: T; rows: number }> {
  const before = eventReadCounts().total;
  const value = await fn();
  return { value, rows: eventReadCounts().total - before };
}

describe("audit: blockedNoAsk and the finding state", () => {
  /** The block reason main used as the finding state: the session's last block of the card. */
  const mainState = (store: Store, card: string, session: string) =>
    String(
      store
        .cardEvents(card)
        .filter((e) => e.kind === "card.blocked" && e.data.session === session)
        .at(-1)?.data.reason ?? "",
    );
  /** The first block main read for the session: its first block of the card. */
  const mainFirstBlock = (store: Store, card: string, session: string) =>
    store
      .cardEvents(card)
      .filter((e) => e.kind === "card.blocked" && e.data.session === session)
      .at(0);

  test("a blocked session is found after 30 minutes, not before, reading few rows", () => {
    const w = world();
    w.engineer(ENG, "A-1");
    w.engineer(OTHER, "A-1");
    w.filler({ card: "A-1" });
    w.store.appendEvent("card.blocked", { card: "A-1", session: OTHER, reason: "other" });
    w.filler({ card: "A-1" }, 50);
    w.store.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "why" });
    w.store.recordSessionExit(ENG, null);
    w.filler({ card: "A-1" });
    const first = mainFirstBlock(w.store, "A-1", ENG);
    if (first === undefined) throw new Error("no block");
    // Warm the resume fold, so the count is of this rule's own reads.
    blockedNoAsk(w.store, w.clock.now());
    const due = first.at + 30 * MIN;
    const before = rowsOf(() => blockedNoAsk(w.store, due - 1));
    expect(before.value).toEqual([]);
    expect(before.rows).toBeLessThanOrEqual(MAX_ROWS);
    const after = rowsOf(() => blockedNoAsk(w.store, due).map((r) => r.session_id));
    expect(after.value).toEqual([ENG]);
    expect(after.rows).toBeLessThanOrEqual(MAX_ROWS);
  });

  test("a finding is due when its block reason changed, not due when it did not", async () => {
    const w = world();
    w.engineer(ENG, "A-1", null);
    w.filler({ card: "A-1" });
    w.store.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "first" });
    w.filler({ card: "A-1" });
    w.store.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "second" });
    // A newer block of another session of the card is not this finding's state.
    w.store.appendEvent("card.blocked", { card: "A-1", session: OTHER, reason: "other" });
    w.filler({ card: "A-1" });
    const ctx: AuditCtx = {
      store: w.store,
      config: Config.parse({ connections: {}, projects: {} }),
      life: {
        clock: w.clock,
        runner: new StubRunner(),
        store: w.store,
        lockDir: tempDir(),
        rolesDir: tempDir(),
      },
      tally: newTally(),
      failed: false,
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const sent = () => messagesOfKind(w.store, "audit-blocked-no-ask").length;
    const finding: Finding = {
      key: "blocked-no-ask:x",
      kind: "blocked-no-ask",
      session: ENG,
      card: "A-1",
      owner: "owner",
    };
    expect(mainState(w.store, "A-1", ENG)).toBe("second");
    // The first send of this state stores the message and its alarm state.
    const first = await rowsOfAsync(() => deliver(ctx, finding));
    expect(sent()).toBe(1);
    expect(first.rows).toBeLessThanOrEqual(MAX_ROWS);
    const quiet = await rowsOfAsync(() => deliver(ctx, finding));
    expect(sent()).toBe(1);
    expect(quiet.rows).toBeLessThanOrEqual(MAX_ROWS);
    w.store.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "third" });
    const due = await rowsOfAsync(() => deliver(ctx, finding));
    expect(sent()).toBe(2);
    expect(due.rows).toBeLessThanOrEqual(MAX_ROWS);
    expect(w.store.auditSent(finding.key)?.sentHash).toBe(mainState(w.store, "A-1", ENG));
  });
});

describe("done cleanup: cleaned", () => {
  /** Main's read: a stop or check after the newest resume, at or after the attempt start. */
  function mainCleaned(row: SessionRow, store: Store): boolean {
    const events = store.sessionEvents(row.session_id);
    const lastResume = events.findLastIndex((e) => e.kind === "session.resume");
    const since = row.resumed_at ?? row.started_at;
    return events
      .slice(lastResume + 1)
      .some((e) => (e.kind === UNIT_STOPPED || e.kind === UNIT_CHECKED) && e.at >= since);
  }

  test("a stop before the newest resume is not a clean, one after it is", () => {
    const w = world();
    w.engineer(ENG, "A-1");
    w.engineer(OTHER, "A-2");
    w.filler({ session: ENG });
    w.store.appendEvent(UNIT_STOPPED, { session: ENG });
    w.filler({ session: ENG });
    w.store.appendEvent("session.resume", { session: ENG });
    const resumedAt = w.clock.now();
    w.filler({ session: ENG });
    // Another session's stop is not this session's.
    w.store.appendEvent(UNIT_CHECKED, { session: OTHER });
    const row = { ...w.row(ENG), resumed_at: resumedAt };
    const before = rowsOf(() => cleaned(row, w.store));
    expect(before.value).toBe(false);
    expect(before.value).toBe(mainCleaned(row, w.store));
    expect(before.rows).toBeLessThanOrEqual(MAX_ROWS);
    w.filler({ session: ENG }, 50);
    w.store.appendEvent(UNIT_CHECKED, { session: ENG });
    const after = rowsOf(() => cleaned(row, w.store));
    expect(after.value).toBe(true);
    expect(after.value).toBe(mainCleaned(row, w.store));
    expect(after.rows).toBeLessThanOrEqual(MAX_ROWS);
    // A stop older than the attempt start is not a clean of this attempt.
    const later = { ...row, resumed_at: w.clock.now() + 1 };
    expect(cleaned(later, w.store)).toBe(false);
    expect(mainCleaned(later, w.store)).toBe(false);
  });

  test("a session never resumed is cleaned by any stop since its start", () => {
    const w = world();
    w.engineer(ENG, "A-1");
    w.filler({ session: ENG });
    const row = w.row(ENG);
    expect(cleaned(row, w.store)).toBe(mainCleaned(row, w.store));
    w.store.appendEvent(UNIT_STOPPED, { session: ENG });
    const got = rowsOf(() => cleaned(row, w.store));
    expect(got.value).toBe(true);
    expect(got.value).toBe(mainCleaned(row, w.store));
    expect(got.rows).toBeLessThanOrEqual(MAX_ROWS);
  });
});

describe("escalation: levelsFor", () => {
  const TO: readonly EscalationLevel[] = ["tl", "em", "owner"];
  const AFTER = 3;
  /** Main's levels: the run count first, then the levels after the last notice. */
  function mainLevels(store: Store, project: string, key: string): readonly EscalationLevel[] {
    const notices = store.eventsWithKey("tick.notice", key);
    const latest = notices.at(-1);
    if (latest === undefined) return TO;
    if (runsWithKey({ store }, project, key, latest.id) < AFTER) return [];
    const told = EscalationLevel.parse(latest.data.level);
    const used = new Set(notices.map((n) => n.data.level));
    return TO.slice(TO.indexOf(told) + 1).filter((l) => !used.has(l));
  }

  function rig() {
    const w = world();
    const ctx = {
      store: w.store,
      escalation: { to: TO, afterTicks: AFTER },
      life: { clock: w.clock },
    };
    const flag = { card: "A-1", key: "k", text: "t" };
    const run = (keys: string[]) =>
      w.store.appendEvent("tick.run", { project: "p", flag_keys: keys });
    const notice = (level: string) =>
      w.store.appendEvent("tick.notice", { key: "k", level, card: "A-1" });
    const levels = () => levelsFor(ctx, "p", flag);
    // A long history of the key before its last notice, mostly other kinds.
    w.filler({ project: "p" });
    for (let i = 0; i < 20; i++) run(["k"]);
    return { ...w, run, notice, levels };
  }

  test("a key with levels left waits for afterTicks runs, as main did", () => {
    const r = rig();
    r.notice("tl");
    r.filler({ project: "p" });
    for (let n = 0; n <= AFTER; n++) {
      if (n > 0) r.run(["k"]);
      const got = rowsOf(() => r.levels());
      expect(got.value).toEqual(mainLevels(r.store, "p", "k"));
      expect(got.value).toEqual(n < AFTER ? [] : ["em", "owner"]);
      expect(got.rows).toBeLessThanOrEqual(MAX_ROWS);
    }
  });

  test("100 trailing runs: the same levels, and the walk reads at most afterTicks + 1 rows", () => {
    const r = rig();
    r.notice("tl");
    for (let i = 0; i < 100; i++) r.run(["k"]);
    const before = eventReadCounts().methods.eachEventNewestFirst ?? 0;
    const got = rowsOf(() => r.levels());
    const walked = (eventReadCounts().methods.eachEventNewestFirst ?? 0) - before;
    expect(got.value).toEqual(["em", "owner"]);
    expect(got.value).toEqual(mainLevels(r.store, "p", "k"));
    expect(walked).toBeGreaterThan(0);
    expect(walked).toBeLessThanOrEqual(AFTER + 1);
    expect(got.rows).toBeLessThanOrEqual(MAX_ROWS);
  });

  test("a key told at its last level makes no walk", () => {
    const r = rig();
    r.notice("tl");
    r.notice("owner");
    for (let i = 0; i < 100; i++) r.run(["k"]);
    const walk = spyOn(r.store, "eachEventNewestFirst");
    const got = rowsOf(() => r.levels());
    expect(got.value).toEqual([]);
    expect(walk).not.toHaveBeenCalled();
    walk.mockRestore();
    expect(got.value).toEqual(mainLevels(r.store, "p", "k"));
    expect(got.rows).toBeLessThanOrEqual(MAX_ROWS);
  });
});

describe("pastRetryWindow", () => {
  /** Main's read: the card's last done or blocked event, by the whole card history. */
  function mainPast(row: SessionRow, store: Store, now: number): boolean {
    if (row.card_id === null) return false;
    if (now - (row.resumed_at ?? row.started_at) <= GONE_WINDOW_MS) return false;
    const outcome = store
      .cardEvents(row.card_id)
      .filter((e) => e.kind === "card.done" || e.kind === "card.blocked")
      .at(-1);
    return outcome === undefined || now - outcome.at > GONE_WINDOW_MS;
  }

  test("an outcome inside the window keeps the row, one outside it does not", () => {
    const w = world();
    w.engineer(ENG, "A-1");
    const row = w.row(ENG);
    w.filler({ card: "A-1" });
    w.store.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "r" });
    w.filler({ card: "A-1" });
    w.store.appendEvent("card.done", { card: "A-1" });
    const doneAt = w.clock.now();
    w.filler({ card: "A-1" });
    // Another card's newer outcome is not this card's.
    w.store.appendEvent("card.done", { card: "A-2" });
    for (const now of [doneAt + GONE_WINDOW_MS, doneAt + GONE_WINDOW_MS + 1]) {
      const got = rowsOf(() => pastRetryWindow(row, { store: w.store, clock: new FakeClock(now) }));
      expect(got.value).toBe(mainPast(row, w.store, now));
      expect(got.value).toBe(now > doneAt + GONE_WINDOW_MS);
      expect(got.rows).toBeLessThanOrEqual(MAX_ROWS);
    }
  });

  test("a card with no outcome is past the window by the age of its start", () => {
    const w = world();
    w.engineer(ENG, "A-1");
    const row = w.row(ENG);
    w.filler({ card: "A-1" });
    const now = START + 10 * GONE_WINDOW_MS;
    const got = rowsOf(() => pastRetryWindow(row, { store: w.store, clock: new FakeClock(now) }));
    expect(got.value).toBe(true);
    expect(mainPast(row, w.store, now)).toBe(true);
    expect(got.rows).toBeLessThanOrEqual(MAX_ROWS);
  });
});

test("audit state reads only its newest check and sees same-pass changes", () => {
  const w = world();
  w.store.appendEvent("tick.audit", { check: "mine", since: START });
  for (let i = 0; i < FILLER; i++) w.store.appendEvent("tick.audit", { check: "other", since: i });
  const reference = w.store.eventsOfKind("tick.audit").findLast((e) => e.data.check === "mine");
  const first = rowsOf(() => auditState(w.store, "mine"));
  expect(first.value.since).toBe(
    typeof reference?.data.since === "number" ? reference.data.since : null,
  );
  expect(first.rows).toBeLessThanOrEqual(1);
  w.store.appendEvent("tick.audit", { check: "mine", since: null });
  const second = rowsOf(() => auditState(w.store, "mine"));
  expect(second.value.since).toBeNull();
  expect(second.rows).toBeLessThanOrEqual(1);
  w.store.close();
});

test("notice counts exclude other projects and respect the strict hour boundary", () => {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (let i = 0; i < 600; i++) store.appendEvent("tick.notice", { project: "other" });
  store.appendEvent("tick.notice", { project: "P" });
  clock.advance(3_600_000);
  for (let i = 0; i < 600; i++) store.appendEvent("tick.notice", { project: "other" });
  const since = clock.now() - 3_600_000 + 1;
  const before = eventReadCounts().total;
  expect(store.countProjectEventsSince("tick.notice", "P", since)).toBe(0);
  store.appendEvent("tick.notice", { project: "P" });
  expect(store.countProjectEventsSince("tick.notice", "P", since)).toBe(1);
  expect(eventReadCounts().total - before).toBeLessThanOrEqual(60);
  store.close();
});
