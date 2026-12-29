/** The loss patterns of the retro, on a made-up week shaped like the rows HQ stored on 2026-12-08. */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import type { Pattern, PatternInput } from "../../../src/metrics/patterns.ts";

/**
 * The helpers load when a test asks for them. A tree without the patterns module fails each
 * test by this assertion, not by an import error that ends the whole file.
 */
const loaded = await import("../../helpers/patterns-kit.ts").catch(() => null);
const kit = () => {
  expect(loaded).not.toBeNull();
  if (loaded === null) throw new Error("the patterns module does not exist");
  return loaded;
};

const report = (input: PatternInput = kit().patternFixture()) =>
  kit().computePatterns(input, kit().END);
const of = (r: ReturnType<typeof report>, source: string): Pattern[] =>
  r.patterns.filter((p) => p.source === source);

describe("skips", () => {
  test("170 picks in 30 minutes on 7 cards cost 1.5 idle slot-hours", () => {
    const [p, ...rest] = of(report(), "skips");
    expect(rest).toEqual([]);
    expect([p?.count, p?.cards.count, p?.cost, p?.unit]).toEqual([170, 7, 1.5, "idle_slot_hours"]);
    expect(report().patterns[0]).toEqual(p);
  });

  test("a span with no capacity record has no cost", () => {
    const input = kit().patternFixture();
    const bare = { ...input, events: input.events.filter((e) => e.kind !== "capacity.set") };
    expect(of(report(bare), "skips")[0]?.cost).toBeNull();
  });
});

describe("no-result sessions", () => {
  test("6 verifiers on one commit are one pattern; a session with a verdict is in none", () => {
    const [p, ...rest] = of(report(), "no-result sessions");
    expect(rest).toEqual([]);
    expect([p?.count, p?.cards.count, p?.detail.starts_per_commit]).toEqual([6, 1, 6]);
    expect(p?.costs.session_minutes).toBeGreaterThan(0);
    expect(p?.costs.tokens).toBe(21_000);
    expect(p?.sessions.samples.length).toBe(5);
  });
});

describe("stops during own work", () => {
  test("3 stops inside a gate run, the fourth only in the plain stops", () => {
    const r = report();
    const own = of(r, "stops during own work");
    expect(own.map((p) => p.count)).toEqual([3]);
    expect(own[0]?.detail.gate_minutes).toBe(120);
    expect(of(r, "stops").map((p) => p.count)).toEqual([4]);
  });
});

describe("owner window", () => {
  test("the two largest groups are the chief of staff SUMMARY and devd BLOCKED", () => {
    const r = report();
    const [a, b] = of(r, "owner window");
    expect([a?.shape, a?.count]).toEqual([["em", "none", "SUMMARY"], 81]);
    expect([b?.shape, b?.count]).toEqual([["devd", "none", "BLOCKED"], 64]);
    expect(r.owner_window).toEqual({ rows: 241, top_two: 145, repeats: 45 });
  });
});

describe("gate time", () => {
  test("ordered by hours; the repeat line holds 46 runs", () => {
    const r = report();
    const gate = of(r, "gate time");
    expect(gate[0]?.shape).toEqual(["full", "passed", "none"]);
    expect(gate[1]?.shape).toEqual(["full", "failed", "tests-failed"]);
    expect(gate.map((p) => p.cost)).toEqual(
      [...gate.map((p) => p.cost)].sort((x, y) => (y ?? 0) - (x ?? 0)),
    );
    expect(r.gate_repeats).toMatchObject({ runs: 46, hours: 6.41 });
  });
});

describe("names", () => {
  test("a copy with other ids, names and texts gives the same patterns", () => {
    const a = report(kit().patternFixture(0));
    const b = report(kit().patternFixture(1));
    const key = (p: Pattern) => [p.id, p.source, p.count, p.cost, p.cards.count, p.sessions.count];
    expect(b.patterns.map(key)).toEqual(a.patterns.map(key));
    expect(b.owner_window).toEqual(a.owner_window);
    expect(b.gate_repeats?.runs).toBe(a.gate_repeats?.runs);
  });

  test("the module holds no card, milestone, machine or project name", () => {
    const file = new URL("../../../src/metrics/patterns.ts", import.meta.url);
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).not.toMatch(/milestone [A-Z]|FRX-|MOX-|acmeco[0-9]/);
  });
});

describe("boundary", () => {
  const picks = (rows: { card: string }[]): PatternInput => ({
    events: rows.map((r, i) => ({
      id: i + 1,
      at: kit().END - 1000 + i,
      kind: "tick.pick",
      data: { card: r.card, outcome: "left-focus", reason: "x" },
    })),
    sessions: [],
    messages: [],
    cards: [],
  });
  const count = (rows: { card: string }[]) => of(report(picks(rows)), "skips").length;

  test("9 rows on 5 cards give none; 10 give one", () => {
    expect(count(Array.from({ length: 9 }, (_, i) => ({ card: `C${i % 5}` })))).toBe(0);
    expect(count(Array.from({ length: 10 }, (_, i) => ({ card: `C${i % 5}` })))).toBe(1);
  });

  test("3 rows on one card give one; 2 give none", () => {
    expect(count([{ card: "C-1" }, { card: "C-1" }, { card: "C-1" }])).toBe(1);
    expect(count([{ card: "C-1" }, { card: "C-1" }])).toBe(0);
  });

  test("10 rows in 10 shapes give none", () => {
    const input = picks([]);
    const events = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      at: kit().END - 1000 + i,
      kind: "tick.pick",
      data: { card: null, outcome: `o${i}x`, reason: "r" },
    }));
    expect(of(report({ ...input, events }), "skips")).toEqual([]);
  });
});

describe("shape cost", () => {
  test("a group below the threshold still has its count and cost; an empty window has 0", () => {
    const input = kit().patternFixture();
    const two = input.events.filter((e) => e.kind === "tick.pick").slice(0, 2);
    const small: PatternInput = {
      ...input,
      events: [...input.events.filter((e) => e.kind === "capacity.set"), ...two],
    };
    expect(of(report(small), "skips")).toEqual([]);
    const id = report().patterns[0]?.id ?? "";
    const from = kit().END - 7 * 86_400_000;
    expect(kit().shapeCostOf(small, id, from, kit().END)).toMatchObject({
      count: 2,
      unit: "idle_slot_hours",
    });
    expect(kit().shapeCostOf(input, id, from, kit().END)).toMatchObject({
      count: 170,
      cost: 1.5,
    });
    expect(kit().shapeCostOf(input, id, kit().END - 1000, kit().END)).toEqual({
      count: 0,
      unit: null,
      cost: 0,
      costs: {},
    });
  });
});

describe("restart and text shape", () => {
  const stops = (extra: PatternInput["events"], sessions: PatternInput["sessions"] = []) => {
    const base = kit().patternFixture();
    const keep = base.events.filter((e) => e.kind === "capacity.set");
    const exits = [0, 1, 2].map((i) => ({
      id: 100 + i,
      at: kit().END - 20 * 60_000 + i * 1000,
      kind: "session.exit",
      data: { session: `a${i}`, card: "C-1", reason: "tick", rule: "r1" },
    }));
    return report({
      ...base,
      events: [...keep, ...exits, ...extra],
      sessions,
      messages: [],
    });
  };
  const session = (id: string, at: number): PatternInput["sessions"][number] => ({
    session_id: id,
    role: "engineer",
    card_id: "C-1",
    project: "p",
    machine: "m",
    runtime: "claude",
    status: "gone",
    started_at: at,
    verifier: false,
    tokens: null,
  });

  test("a session that started after the end of the window is not a restart", () => {
    const end = kit().END;
    const none = of(stops([]), "stops")[0]?.costs.session_minutes;
    const later = of(stops([], [session("late", end + 60_000)]), "stops")[0]?.costs.session_minutes;
    const inside = of(stops([], [session("soon", end - 5 * 60_000)]), "stops")[0]?.costs
      .session_minutes;
    expect(later).toBe(none);
    expect(inside).toBeLessThan(none ?? 0);
  });

  test("gate minutes end at the restart of the card, not at the end of the gate", () => {
    const end = kit().END;
    const gate = (restart: boolean): number | undefined => {
      const attempt = {
        id: 200,
        at: end - 10 * 60_000,
        kind: "verify.attempt",
        data: { card: "C-1", stage: "full", outcome: "passed", duration_ms: 20 * 60_000 },
      };
      const sessions = restart ? [session("again", end - 15 * 60_000)] : [];
      return of(stops([attempt], sessions), "stops during own work")[0]?.detail.gate_minutes;
    };
    expect(gate(false)).toBeGreaterThan(gate(true) ?? 0);
  });

  test("a hexadecimal id of letters only does not split a shape", () => {
    const text = (id: string) => `rebase of ${id} failed on the tree`;
    const events = ["deadbeefcafe", "facade12345", "abcdefabcdef"].flatMap((id, i) =>
      Array.from({ length: 4 }, (_, j) => ({
        id: i * 10 + j + 1,
        at: kit().END - 1000 + i * 10 + j,
        kind: "tick.error",
        data: { card: "C-1", stage: "x", error: text(id) },
      })),
    );
    const found = of(report({ events, sessions: [], messages: [], cards: [] }), "errors");
    expect(found.map((p) => p.count)).toEqual([12]);
  });
});
