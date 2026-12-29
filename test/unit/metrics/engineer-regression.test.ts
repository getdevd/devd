import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { buildTimeline } from "../../../src/metrics/timeline.ts";
import { tempDir } from "../../helpers/tmp.ts";

const M = 60_000;
const START = Date.UTC(2026, 9, 21, 12);
const E1 = "11111111-1111-4111-8111-111111111111";
const E2 = "22222222-2222-4222-8222-222222222222";
const TL = "33333333-3333-4333-8333-333333333333";
const EM = "44444444-4444-4444-8444-444444444444";

test("UUID engineers: carry-in, recorded exits, resume and mixed roles give exactly 8 minutes", () => {
  const clock = new FakeClock(START - 70 * M);
  const opened = Store.open(join(tempDir(), "store.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const s = opened.value;
  const rows: [string, "engineer" | "tl" | "em"][] = [
    [E1, "engineer"],
    [E2, "engineer"],
    [TL, "tl"],
    [EM, "em"],
  ];
  for (const [id, role] of rows) {
    s.insertSession({
      session_id: id,
      name: id,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: clock.now(),
    });
  }
  for (const id of [E1, TL, EM]) s.appendEvent("session.active", { session: id });
  clock.advance(40 * M);
  s.appendEvent("card.moved", { card: "A-1", state: "ready" });
  clock.advance(2 * M);
  s.appendEvent("session.active", { session: E2 });
  clock.advance(2 * M);
  expect(s.recordSessionExit(E1, null)).toBe(true);
  clock.advance(M);
  expect(s.markSessionResumed(E1)).toBe(true);
  clock.advance(M);
  expect(s.recordSessionExit(E1, null)).toBe(true);
  clock.advance(M);
  s.appendEvent("session.idle", { session: E2 });
  clock.advance(3 * M);
  s.appendEvent("card.moved", { card: "A-1", state: "in_progress" });
  expect(s.getSession(E1)?.status).toBe("gone");
  const events = s.listEvents();
  const sessions = s.listSessions();
  const calc = (now: number) =>
    buildTimeline({ events, sessions, now, windowMs: 30 * M, engineerCap: 2 });
  expect(calc(START - 20 * M).idle_slot_minutes).toBe(8);
  expect([
    calc(START - 29 * M).idle_slot_minutes,
    calc(START - 27 * M).idle_slot_minutes,
    calc(START - 24 * M).idle_slot_minutes,
    calc(START - 20 * M).idle_slot_minutes,
  ]).toEqual([1, 2, 4, 8]);
  s.close();
});

test("ordered marks are idempotent, resume needs an active mark, and gone does not imply exit", () => {
  const row = (session_id: string, role = "engineer", status = "gone") => ({
    session_id,
    role,
    status,
  });
  const event = (id: number, minute: number, kind: string, session: unknown) => ({
    id,
    at: START + minute * M,
    kind,
    data: { session },
  });
  const wait = [
    { id: 100, at: START, kind: "card.moved", data: { card: "A-1", state: "ready" } },
    {
      id: 101,
      at: START + 10 * M,
      kind: "card.moved",
      data: { card: "A-1", state: "in_progress" },
    },
  ];
  const calc = (events: ReturnType<typeof event>[], sessions = [row(E1)]) =>
    buildTimeline({
      events: [...wait, ...events],
      sessions,
      now: START + 10 * M,
      windowMs: 10 * M,
      engineerCap: 1,
    });
  expect(calc([]).idle_slot_minutes).toBe(10);
  expect(calc([event(1, -2, "session.active", E1)]).idle_slot_minutes).toBe(0);
  expect(
    calc([event(1, -3, "session.active", E1), event(2, -2, "session.exit", E1)]).idle_slot_minutes,
  ).toBe(10);
  const marks = [
    event(1, -1, "session.active", E1),
    event(2, -1, "session.active", E1),
    event(3, 2, "session.exit", E1),
    event(4, 2, "session.exit", E1),
    event(5, 3, "session.resume", E1),
    event(6, 5, "session.active", E1),
    event(7, 7, "session.idle", E1),
    event(8, 7, "session.idle", E1),
  ];
  expect(calc(marks).idle_slot_minutes).toBe(6);
  expect(calc([...marks, event(9, 7, "session.active", E1)]).idle_slot_minutes).toBe(3);
  expect(calc([...marks, event(0, 7, "session.active", E1)]).idle_slot_minutes).toBe(6);
  expect(
    buildTimeline({
      events: marks,
      sessions: [row(E1)],
      now: START + 10 * M,
      windowMs: 10 * M,
      engineerCap: 1,
    }).idle_slot_minutes,
  ).toBe(0);
});

test("unmatched prefixed carry-in activity never fills engineer capacity", () => {
  const t = buildTimeline({
    events: [
      { id: 1, at: START - M, kind: "session.active", data: { session: E1 } },
      { id: 2, at: START - M, kind: "session.active", data: { session: "eng:missing" } },
      { id: 3, at: START, kind: "card.moved", data: { card: "A-1", state: "ready" } },
      {
        id: 4,
        at: START + 10 * M,
        kind: "card.moved",
        data: { card: "A-1", state: "in_progress" },
      },
    ],
    sessions: [{ session_id: E1, role: "engineer", status: "running" }],
    now: START + 10 * M,
    windowMs: 10 * M,
    engineerCap: 2,
  });
  expect(t.idle_slot_minutes).toBe(10);
  expect(t.coverage).toMatchObject({ complete_join: false, unmatched_session_ids: 1 });
});

test("role joins and distinct unmatched and malformed carry-in marks are disclosed", () => {
  const events = [
    { id: 1, at: START - M, kind: "session.active", data: { session: "eng:legacy" } },
    { id: 2, at: START - M, kind: "session.active", data: { session: "eng:tl" } },
    { id: 3, at: START - M, kind: "session.active", data: { session: "eng:missing" } },
    { id: 4, at: START - M, kind: "session.active", data: { session: "eng:missing" } },
    { id: 5, at: START - M, kind: "session.active", data: { session: E2 } },
    { id: 6, at: START - M, kind: "session.idle", data: {} },
    { id: 7, at: START - M, kind: "session.exit", data: { session: 42 } },
    { id: 8, at: START, kind: "card.moved", data: { card: "A-1", state: "ready" } },
    { id: 9, at: START + 10 * M, kind: "card.moved", data: { card: "A-1", state: "in_progress" } },
  ];
  const sessions = [
    { session_id: "eng:legacy", role: "engineer", status: "running" },
    { session_id: "eng:tl", role: "tl", status: "running" },
  ];
  const build = (rows: typeof sessions, cap: number) =>
    buildTimeline({
      events,
      sessions: rows,
      now: START + 10 * M,
      windowMs: 10 * M,
      engineerCap: cap,
    });
  const t = build(sessions, 1);
  expect(t.idle_slot_minutes).toBe(0);
  expect(build(sessions, 2).idle_slot_minutes).toBe(10);
  expect(t.coverage).toMatchObject({
    complete_join: false,
    unmatched_session_ids: 2,
    unattributed_marks: 2,
  });
  expect(t.coverage.limitations).toContain("pruned");
  expect(t.assumptions.engineer_cap).toBe(1);
  const empty = buildTimeline({
    events: [],
    sessions: [],
    now: START,
    windowMs: M,
    engineerCap: 4,
  });
  expect(empty.coverage.complete_join).toBe(true);
  expect(empty.coverage.limitations).toContain("No events do not prove absence");
});
