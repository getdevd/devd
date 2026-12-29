import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { TimelineEvent } from "../../../src/metrics/timeline.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 9, 21, 12);

let nextId = 1;
const ev = (at: number, kind: string, data: Record<string, unknown>): TimelineEvent => ({
  id: nextId++,
  at,
  kind,
  data,
});
const moved = (at: number, card: string, state: string) => ev(at, "card.moved", { card, state });
const landed = (at: number, card: string) => ev(at, "card.landed", { card });
const on = (at: number, session: string) => ev(at, "session.active", { session });
const off = (at: number, session: string) => ev(at, "session.idle", { session });

const T0 = NOW - 2 * HOUR;
const load = async () => {
  const mod = await import("../../../src/metrics/timeline.ts").catch(() => null);
  expect(mod?.buildTimeline).toBeDefined();
  if (mod === null) throw new Error("timeline module missing");
  return mod.buildTimeline;
};
type Extra = { hours?: number; cap?: number; now?: number };

const builder = async () => {
  const buildTimeline = await load();
  return (events: TimelineEvent[], extra: Extra = {}) =>
    buildTimeline({
      events,
      sessions: ["eng:a", "eng:b", "eng:c", "eng:d"].map((session_id) => ({
        session_id,
        status: "running",
        role: "engineer",
      })),
      now: extra.now ?? NOW,
      windowMs: (extra.hours ?? 24) * HOUR,
      engineerCap: extra.cap ?? 4,
    });
};

test("one card: ordered changes, ready-wait and per-kind call totals", async () => {
  const build = await builder();
  const t = build([
    ev(T0 + 14 * MIN, "verify.attempt", { card: "A-1", duration_ms: 2500 }),
    moved(T0 + 12 * MIN, "A-1", "in_progress"),
    moved(T0, "A-1", "ready"),
    ev(T0 + 20 * MIN, "verify.attempt", { card: "A-1", duration_ms: 1500 }),
    ev(T0 + 21 * MIN, "review.call", { card: "A-1", outcome: "pass" }),
    ev(T0 + 22 * MIN, "review.call", { card: "A-1", outcome: "fail", duration_ms: 4000 }),
    ev(T0 + 30 * MIN, "pmv.call", { card: "A-1", commit: "c", outcome: "pass", duration_ms: 700 }),
  ]);
  const c = t.cards[0];
  expect(c?.changes).toEqual([
    { at: T0, state: "ready" },
    { at: T0 + 12 * MIN, state: "in_progress" },
  ]);
  expect(c?.ready_wait_s).toBe(720);
  expect(c?.verify).toEqual({ count: 2, duration_s: 4 });
  expect(c?.review).toEqual({ count: 2, duration_s: 4 });
  expect(c?.pmv).toEqual({ count: 1, duration_s: 0.7 });
});

test("a wait with no in-progress move ends at now and is open", async () => {
  const build = await builder();
  const now = T0 + 30 * MIN;
  const t = build(
    [
      moved(T0, "A-1", "ready"),
      moved(T0, "B-1", "ready"),
      moved(T0 + 12 * MIN, "B-1", "in_progress"),
    ],
    { now },
  );
  const [a, b] = t.cards;
  expect([a?.ready_wait_s, a?.open]).toEqual([1800, true]);
  expect([b?.ready_wait_s, b?.open]).toEqual([720, false]);
});

test("landed per slot-day follows the cap and the window", async () => {
  const build = await builder();
  const events = [
    landed(NOW - 1 * HOUR, "A"),
    landed(NOW - 2 * HOUR, "B"),
    landed(NOW - 3 * HOUR, "C"),
  ];
  expect(build(events, { hours: 24 }).landed_per_slot_day).toBe(0.75);
  expect(build(events, { hours: 12 }).landed_per_slot_day).toBe(1.5);
});

test("idle slot minutes count only a waiting card with a free slot, eng: sessions only", async () => {
  const build = await builder();
  const wait = [moved(T0, "A-1", "ready"), moved(T0 + 10 * MIN, "A-1", "in_progress")];
  expect(build(wait).idle_slot_minutes).toBe(10);
  const four = ["eng:a", "eng:b", "eng:c", "eng:d"].map((n) => on(T0 - MIN, n));
  expect(build([...wait, ...four]).idle_slot_minutes).toBe(0);
  const three = ["eng:a", "eng:b", "eng:c"].map((n) => on(T0 - MIN, n));
  expect(
    build([...wait, ...three, on(T0 - MIN, "em"), on(T0 - MIN, "tl:devd")]).idle_slot_minutes,
  ).toBe(10);
});

test("carry-in counts the clipped wait; events after now and landings outside are ignored", async () => {
  const build = await builder();
  const start = NOW - 1 * HOUR;
  const t = build(
    [
      moved(start - 30 * MIN, "A-1", "ready"),
      moved(start + 10 * MIN, "A-1", "in_progress"),
      landed(start - MIN, "X-1"),
      landed(NOW + MIN, "Y-1"),
      moved(NOW + MIN, "Z-1", "ready"),
    ],
    { hours: 1 },
  );
  expect(t.ready_wait_mean_s).toBe(600);
  expect(t.idle_slot_minutes).toBe(10);
  expect(t.landed_per_slot_day).toBe(0);
  expect(t.cards.map((c) => c.card)).toEqual(["A-1"]);
  const busy = ["eng:a", "eng:b", "eng:c", "eng:d"].map((n) => on(start - HOUR, n));
  expect(
    build([moved(start - 30 * MIN, "A-1", "ready"), ...busy], { hours: 1 }).idle_slot_minutes,
  ).toBe(0);
  const freed = [...busy, off(start + 20 * MIN, "eng:a")];
  expect(
    build([moved(start - 30 * MIN, "A-1", "ready"), ...freed], { hours: 1 }).idle_slot_minutes,
  ).toBe(40);
});

test("the mean of waits is whole seconds, and 0 with none", async () => {
  const build = await builder();
  const t = build([
    moved(T0, "A-1", "ready"),
    moved(T0 + 10 * MIN, "A-1", "in_progress"),
    moved(T0, "B-1", "ready"),
    moved(T0 + 20 * MIN, "B-1", "in_progress"),
  ]);
  expect(t.ready_wait_mean_s).toBe(900);
  expect(build([]).ready_wait_mean_s).toBe(0);
});

function seededHome(): string {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ maxEngineers: 2 }));
  const clock = new FakeClock(T0);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store did not open");
  const s = opened.value;
  s.appendEvent("card.moved", { card: "A-1", state: "ready" });
  clock.advance(10 * MIN);
  s.appendEvent("card.moved", { card: "A-1", state: "in_progress" });
  s.insertSession({
    session_id: "eng:A-1",
    name: "eng:A-1",
    role: "engineer",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: T0,
  });
  s.appendEvent("session.active", { session: "eng:A-1" });
  s.appendEvent("verify.attempt", { card: "A-1", attempt: 1, outcome: "pass", duration_ms: 3000 });
  s.appendEvent("card.landed", { card: "A-1" });
  s.close();
  return home;
}

async function run(home: string, args: string[]) {
  let out = "";
  let err = "";
  const nope = () => {
    throw new Error("not used");
  };
  const deps: CliDeps = {
    clock: new FakeClock(NOW),
    env: { HOME: home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: nope,
    reviewer: nope,
    verifyResults: nope,
    runner: nope,
    git: nope,
    codeHost: nope,
    readStdin: async () => "",
  };
  const code = await main(["metrics", "timeline", ...args], deps);
  return { code, out, err };
}

test("devd metrics timeline prints the seeded figures as JSON and as text", async () => {
  const home = seededHome();
  const json = await run(home, ["--json"]);
  expect(json.code).toBe(0);
  const body = JSON.parse(json.out);
  expect(body.cards.map((c: { card: string }) => c.card)).toEqual(["A-1"]);
  expect(body.cards[0].ready_wait_s).toBe(600);
  expect(body.cards[0].verify).toEqual({ count: 1, duration_s: 3 });
  expect(body.landed_per_slot_day).toBe(0.5);
  expect(body.idle_slot_minutes).toBe(10);
  expect(body.ready_wait_mean_s).toBe(600);
  const text = await run(home, []);
  expect(text.out).toContain("A-1");
  expect(text.out).toContain("landed_per_slot_day: 0.5");
  expect(text.out).toContain("idle_slot_minutes: 10");
  expect(text.out).toContain("ready_wait_mean_s: 600");
});

test("an empty store prints the three totals as 0", async () => {
  const home = tempDir();
  const r = await run(home, ["--json"]);
  expect(r.code).toBe(0);
  const body = JSON.parse(r.out);
  expect([body.landed_per_slot_day, body.idle_slot_minutes, body.ready_wait_mean_s]).toEqual([
    0, 0, 0,
  ]);
  expect(body.cards).toEqual([]);
});

test("a bad --hours value exits non-zero and names the flag", async () => {
  for (const bad of ["0", "-1", "abc"]) {
    const r = await run(tempDir(), ["--hours", bad]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--hours");
  }
});

test("a wait ends only at the next in-progress move, not at another state", async () => {
  const build = await builder();
  const t = build([
    moved(T0, "A-1", "ready"),
    moved(T0 + 5 * MIN, "A-1", "todo"),
    moved(T0 + 10 * MIN, "A-1", "in_progress"),
  ]);
  expect(t.cards[0]?.ready_wait_s).toBe(600);
  expect(t.idle_slot_minutes).toBe(10);
});

test("the mean rounds down to whole seconds", async () => {
  const build = await builder();
  const t = build([
    moved(T0, "A-1", "ready"),
    moved(T0 + 1500, "A-1", "in_progress"),
    moved(T0, "B-1", "ready"),
    moved(T0 + 2000, "B-1", "in_progress"),
  ]);
  // (1.5 s + 2 s) / 2 = 1.75 s, rounded down
  expect(t.ready_wait_mean_s).toBe(1);
  expect(t.cards.map((c) => c.ready_wait_s)).toEqual([1, 2]);
});
