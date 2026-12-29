import { expect, test } from "bun:test";
import type { TimelineEvent } from "../../../src/metrics/timeline.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 9, 21, 12);
const T0 = NOW - 3 * HOUR;

let nextId = 1;
const ev = (at: number, kind: string, data: Record<string, unknown>): TimelineEvent => ({
  id: nextId++,
  at,
  kind,
  data,
});
const idle = (at: number, session: string) => ev(at, "session.idle", { session, reason: "gate" });
const exit = (at: number, session: string) => ev(at, "session.exit", { session });

const build = async (
  events: TimelineEvent[],
  gone: string[],
  now = NOW,
): Promise<ReturnType<typeof import("../../../src/metrics/timeline.ts")["buildTimeline"]>> => {
  const mod = await import("../../../src/metrics/timeline.ts").catch(() => null);
  expect(mod?.buildTimeline).toBeDefined();
  if (mod === null) throw new Error("timeline module missing");
  return mod.buildTimeline({
    events,
    now,
    windowMs: 24 * HOUR,
    engineerCap: 4,
    sessions: gone.map((session_id) => ({
      session_id,
      status: "gone",
      role: "engineer",
      started_at: T0,
    })),
  });
};

test("a gone session's idle span ends at its exit, whatever the report time", async () => {
  const events = [idle(T0, "s1"), exit(T0 + 30 * MIN, "s1")];
  const a = await build(events, ["s1"]);
  const b = await build(events, ["s1"], NOW + 5 * HOUR);
  expect(a.idle_spans[0]?.idle_minutes).toBe(30);
  expect(b.idle_spans[0]?.idle_minutes).toBe(30);
  expect(a.idle_spans[0]?.to).toBe(T0 + 30 * MIN);
});

test("a running session keeps its idle span open to the report time", async () => {
  const events = [idle(T0, "s1")];
  const a = await build(events, []);
  const b = await build(events, [], NOW + HOUR);
  expect(a.idle_spans[0]?.to).toBeNull();
  expect([a.idle_spans[0]?.idle_minutes, b.idle_spans[0]?.idle_minutes]).toEqual([180, 240]);
});

test("a gone session with no exit event ends at its last event and is idle_unknown", async () => {
  const events = [idle(T0, "s1"), ev(T0 + 10 * MIN, "session.note", { session: "s1" })];
  const t = await build(events, ["s1"]);
  expect(t.idle_spans[0]?.idle_minutes).toBe(10);
  expect(t.idle_spans[0]?.idle_unknown).toBe(true);
  expect(t.idle_spans[0]?.to).toBe(T0 + 10 * MIN);
});

test("a gone session with no event after the idle mark gets 0 minutes", async () => {
  const t = await build([idle(T0, "s1")], ["s1"]);
  expect(t.idle_spans[0]?.idle_minutes).toBe(0);
  expect(t.idle_spans[0]?.idle_unknown).toBe(true);
});

test("an exit before the idle start gives 0 minutes, not a negative figure", async () => {
  const t = await build([exit(T0 - MIN, "s1"), idle(T0, "s1")], ["s1"]);
  expect(t.idle_spans[0]?.idle_minutes).toBe(0);
});

test("ready-wait runs from the todo move to the spawn, and is null with no todo move", async () => {
  const t = await build(
    [
      ev(T0, "card.moved", { card: "A-1", state: "todo" }),
      ev(T0 + 7 * MIN, "card.moved", { card: "A-1", state: "in_progress" }),
      ev(T0, "card.moved", { card: "A-2", state: "in_progress" }),
    ],
    [],
  );
  expect(t.cards.find((c) => c.card === "A-1")?.ready_wait_s).toBe(420);
  expect(t.cards.find((c) => c.card === "A-2")?.ready_wait_s).toBeNull();
});

test("a gone session with no event at all gets 0 idle minutes and idle_unknown", async () => {
  const t = await build([], ["s9"]);
  expect(t.idle_spans.map((s) => [s.session, s.idle_minutes, s.idle_unknown])).toEqual([
    ["s9", 0, true],
  ]);
});
