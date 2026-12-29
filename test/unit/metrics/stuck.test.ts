import { expect, test } from "bun:test";
import {
  buildStuckReport,
  DAY_MS,
  type StuckInput,
  type StuckMessage,
  type StuckSession,
} from "../../../src/metrics/stuck.ts";
import type { TimeEvent } from "../../../src/metrics/time.ts";

const HOUR = 3_600_000;
const D0 = Date.UTC(2026, 9, 20); // a day start
const NOW = D0 + 3 * DAY_MS + 12 * HOUR; // noon, three days later

let seq = 0;
const ev = (kind: string, at: number, data: Record<string, unknown>): TimeEvent => ({
  id: ++seq,
  at,
  kind,
  data,
});
const landed = (card: string, at: number) => ev("card.landed", at, { card, connection: "c" });
const verdict = (card: string, at: number, v: "PASS" | "FAIL") =>
  ev("pmv.verdict", at, { card, commit: "x", verdict: v });
const wait = (card: string, at: number) =>
  ev("pmv.wait", at, { card, commit: "x", kind: "release" });
const finished = (card: string, at: number) => ev("card.finished", at, { card, connection: "c" });

function run(parts: Partial<StuckInput>) {
  return buildStuckReport({
    events: [],
    sessions: [],
    messages: [],
    closedNow: new Set(),
    now: NOW,
    days: 4,
    thresholdMs: 6 * HOUR,
    ...parts,
  });
}
const day = (r: ReturnType<typeof run>, n: number) => r.days[n];

test("a landed card with only card.done is landed-unchecked once older than the threshold", () => {
  seq = 0;
  const at = D0 + HOUR;
  const events = [landed("A", at), ev("card.done", at + 1000, { card: "A" })];
  const r = run({ events });
  expect(r.days.map((d) => d.cards["landed-unchecked"].length)).toEqual([1, 1, 1, 1]);
  // the same card with a wait after the landing is not stuck
  const held = run({ events: [...events, wait("A", at + 2000)] });
  expect(held.days.every((d) => d.stuck.total === 0)).toBe(true);
});

test("a card younger than the threshold is not stuck on the day it landed", () => {
  seq = 0;
  const r = run({ events: [landed("A", D0 + 20 * HOUR)] });
  expect(day(r, 0)?.stuck.total).toBe(0);
  expect(day(r, 1)?.stuck.total).toBe(1);
});

test("a PASS with no card.finished is passed-unfinished, not landed-unchecked", () => {
  seq = 0;
  const events = [
    landed("A", D0),
    verdict("A", D0 + HOUR, "PASS"),
    ev("card.done", D0 + 2 * HOUR, { card: "A" }),
  ];
  const r = run({ events });
  expect(day(r, 1)?.stuck.by_shape).toMatchObject({
    "passed-unfinished": 1,
    "landed-unchecked": 0,
  });
  const done = run({ events: [...events, finished("A", D0 + 3 * HOUR)] });
  expect(done.days.every((d) => d.stuck.total === 0)).toBe(true);
});

test("a FAIL with no wait is fail-idle; a wait or a new landing changes that", () => {
  seq = 0;
  const base = [landed("A", D0), verdict("A", D0 + HOUR, "FAIL")];
  expect(day(run({ events: base }), 1)?.stuck.by_shape["fail-idle"]).toBe(1);
  const withWait = [...base, wait("A", D0 + HOUR + 1)];
  expect(run({ events: withWait }).days.every((d) => d.stuck.total === 0)).toBe(true);
  // a rerun landing on day 2 restarts the card: unchecked once old, not fail-idle
  const rerun = [...base, landed("A", D0 + DAY_MS + 2 * HOUR)];
  const r = run({ events: rerun });
  expect(day(r, 0)?.stuck.by_shape["fail-idle"]).toBe(1);
  expect(day(r, 2)?.stuck.by_shape).toMatchObject({ "fail-idle": 0, "landed-unchecked": 1 });
});

test("a card stuck on day 0 and finished on day 2 is counted on day 0 only", () => {
  seq = 0;
  const events = [landed("A", D0), finished("A", D0 + 2 * DAY_MS + HOUR)];
  const r = run({ events });
  expect(r.days.map((d) => d.stuck.total)).toEqual([1, 1, 0, 0]);
});

test("a verdict after the first landing still counts on a day between two landings", () => {
  seq = 0;
  const events = [
    landed("A", D0),
    verdict("A", D0 + HOUR, "PASS"),
    landed("A", D0 + 2 * DAY_MS + HOUR),
  ];
  const r = run({ events });
  expect(day(r, 0)?.stuck.by_shape["passed-unfinished"]).toBe(1);
  expect(day(r, 1)?.stuck.by_shape["landed-unchecked"]).toBe(0);
});

const eng = (card: string, started: number): StuckSession => ({
  session_id: `s-${card}`,
  role: "engineer",
  card_id: card,
  started_at: started,
});

test("a live Engineer on a landed card is slot-held-merged; an exit ends it; a resume restarts it", () => {
  seq = 0;
  const base = [landed("A", D0 + 2 * HOUR), wait("A", D0 + 3 * HOUR)];
  const sessions = [eng("A", D0)];
  expect(day(run({ events: base, sessions }), 0)?.stuck.by_shape["slot-held-merged"]).toBe(1);
  const exited = [...base, ev("session.exit", D0 + 4 * HOUR, { session: "s-A", card: "A" })];
  expect(run({ events: exited, sessions }).days.every((d) => d.stuck.total === 0)).toBe(true);
  const resumed = [...exited, ev("session.resume", D0 + DAY_MS + HOUR, { session: "s-A" })];
  const r = run({ events: resumed, sessions });
  expect(day(r, 0)?.stuck.total).toBe(0);
  expect(day(r, 1)?.stuck.by_shape["slot-held-merged"]).toBe(1);
});

test("a card in review with a live Engineer and no landing is not counted", () => {
  seq = 0;
  const events = [ev("card.moved", D0, { card: "A", state: "in_review" })];
  expect(run({ events, sessions: [eng("A", D0)] }).days.every((d) => d.stuck.total === 0)).toBe(
    true,
  );
});

test("repeating bookkeeping events neither add nor hide a card", () => {
  seq = 0;
  const events = [landed("A", D0), ev("card.blocked-checked", D0 + 5 * DAY_MS, { card: "A" })];
  expect(day(run({ events }), 1)?.stuck.by_shape["landed-unchecked"]).toBe(1);
});

test("the tracker closed state drops a card for today only", () => {
  seq = 0;
  const events = [landed("A", D0)];
  const r = run({ events, closedNow: new Set(["c:A"]) });
  expect(r.days.map((d) => d.stuck.total)).toEqual([1, 1, 1, 0]);
});

const msg = (p: Partial<StuckMessage> & { created_at: number }): StuckMessage => ({
  type: "message",
  from_addr: "s1",
  to_addr: "owner",
  text: "hi",
  reply_to: null,
  ...p,
});

test("asks count once with escalated as a subcount; tells split by cause; answers drop out", () => {
  const at = D0 + HOUR;
  const messages = [
    msg({ type: "ask", created_at: at }),
    msg({ type: "ask", created_at: at, escalated_from: 5 }),
    msg({ created_at: at, text: "BLOCKED: devd tick: x" }),
    msg({ created_at: at, text: "BLOCKED: devd audit: x" }),
    msg({ created_at: at, from_addr: "poll" }),
    msg({ created_at: at, reply_to: 3 }),
    msg({ created_at: at, to_addr: "em" }),
  ];
  const d = day(run({ messages }), 0);
  expect(d?.asks).toBe(2);
  expect(d?.escalated).toBe(1);
  expect(d?.tells).toMatchObject({ "blocked-tick": 1, "blocked-audit": 1, poll: 1, other: 0 });
});
