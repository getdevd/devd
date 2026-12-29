/** The retro measures, on a fixture of one made-up week whose numbers were worked out by hand. */
import { describe, expect, test } from "bun:test";
import { buildFleet } from "../../../src/metrics/fleet.ts";
import {
  computeMeasures,
  type Measure,
  type MeasureInput,
  type Measures,
} from "../../../src/metrics/retro-measures.ts";
import { fixture } from "../../helpers/retro-fixture.parser.ts";

const { input } = fixture;
const { end, days } = fixture;

const measures = (i: MeasureInput = input): Measures => computeMeasures(i, end, days);
const all = (m: Measures): Measure[] => m.groups.flatMap((g) => [...g.measures]);

/** The measures of one group by name; the fixture holds a daily block of every name. */
function checkGroup(group: string, names: readonly string[]): void {
  const m = measures();
  const g = m.groups.find((x) => x.name === group);
  const want = fixture.expected[group] ?? {};
  expect(g?.measures.map((x) => x.name)).toEqual([...names]);
  expect(Object.keys(want)).toEqual([...names]);
  for (const x of g?.measures ?? []) {
    expect([x.name, x.value]).toEqual([x.name, want[x.name] ?? "missing"]);
    expect([x.name, x.daily]).toEqual([x.name, fixture.daily[x.name] ?? "missing"]);
  }
}

describe("autonomy", () => {
  test("counts what people did, the stops with no restart, and unknown actors", () => {
    checkGroup("autonomy", [
      "owner_prompt_count",
      "owner_messages",
      "stops_by_person",
      "resumes_by_person",
      "starts_by_person",
      "resumes_unknown",
      "starts_unknown",
      "stops_with_no_restart",
    ]);
  });

  test("a session the tick resumed within 60 minutes is not a stop with no restart", () => {
    const stops = (extra: MeasureInput["events"]) =>
      all(measures({ ...input, events: [...input.events, ...extra] })).find(
        (x) => x.name === "stops_with_no_restart",
      );
    expect(stops([])?.value).toBe(2);
    // S-b stopped by a rule at hour 12 of day 1; a tick resume 30 minutes later restarts it.
    const at =
      (fixture.input.events.find((e) => e.data.session === "S-b" && e.kind === "session.exit")
        ?.at ?? 0) +
      30 * 60_000;
    expect(
      stops([{ at, kind: "session.auto-resume", data: { session: "S-b", cause: "message" } }])
        ?.value,
    ).toBe(1);
    expect(
      stops([{ at: at + 31 * 60_000, kind: "session.auto-resume", data: { session: "S-b" } }])
        ?.value,
    ).toBe(2);
  });

  test("a resume stored without by is counted under unknown, never as a person or the tick", () => {
    const unknown = all(measures()).find((x) => x.name === "resumes_unknown");
    expect(unknown?.value).toBe(1);
    expect(unknown?.daily[6]).toBe(1);
  });
});

describe("throughput", () => {
  test("counts finished, verified and done-without-PASS cards, and the time to the first PASS", () => {
    checkGroup("throughput", [
      "cards_finished",
      "cards_verified",
      "cards_done_24h_no_pass",
      "first_session_to_pass_median",
      "first_session_to_pass_p90",
      "idle_slot_hours_while_ready_wait",
    ]);
  });

  test("a card with only landings is not finished, and the idle hours equal the fleet report", () => {
    const m = all(measures());
    expect(m.find((x) => x.name === "cards_finished")?.value).toBe(6);
    const fleet = buildFleet({
      window: { start: end - days * 86_400_000, end },
      events: input.events,
      sessions: input.sessions,
      cardClasses: new Map(),
      cardRepos: new Map(Object.entries(input.cardRepos)),
      machineRepos: new Map(Object.entries(input.machineRepos).map(([k, v]) => [k, new Set(v)])),
      turns: [],
      pricer: { price: () => null, provider: () => "none" },
      capacity: input.events
        .filter((e) => e.kind === "capacity.set")
        .map((e) => ({ at: e.at, slots: Number(e.data.slots), machine: String(e.data.machine) })),
      version: "",
    });
    expect(fleet.totals.preventable_slot_minutes / 60).toBe(6);
    expect(m.find((x) => x.name === "idle_slot_hours_while_ready_wait")?.value).toBe(6);
  });

  test("without capacity.set rows the idle line is no data", () => {
    const none = measures({
      ...input,
      events: input.events.filter((e) => e.kind !== "capacity.set"),
    });
    const idle = all(none).find((x) => x.name === "idle_slot_hours_while_ready_wait");
    expect(idle?.value).toBeNull();
    expect(idle?.daily.every((d) => d === null)).toBe(true);
  });
});

describe("efficiency", () => {
  test("counts gate hours by stage and outcome, repeated runs, and verifier waste", () => {
    checkGroup("efficiency", [
      "gate_hours",
      "gate_hours_per_landed_card",
      "gate_hours_static_passed",
      "gate_hours_static_failed",
      "gate_hours_static_inconclusive",
      "gate_hours_full_passed",
      "gate_hours_full_failed",
      "gate_hours_full_inconclusive",
      "repeated_full_runs",
      "verifier_minutes_per_landed_card",
      "verifiers_with_no_verdict",
      "cards_with_3_verifier_starts",
      "cards_with_3_failed_full_runs",
    ]);
  });
});

describe("tokens", () => {
  test("gives tokens per landed card, role shares, and the top sessions by new tokens", () => {
    checkGroup("tokens", [
      "new_tokens_per_landed_card",
      "cached_read_tokens_per_landed_card",
      "new_token_share_engineer",
      "new_token_share_verifier",
      "new_token_share_tl",
      "new_token_share_em",
      "new_token_share_operator",
      "new_token_share_other",
    ]);
    const m = measures();
    expect(m.top_sessions.value).toEqual(fixture.top_sessions.value);
    expect(m.top_sessions.daily).toEqual(fixture.top_sessions.daily);
  });

  test("only the standing session's turns inside the window count", () => {
    const standing = input.turns.filter((t) => t.at > end - days * 86_400_000 && t.at <= end);
    expect(standing).toHaveLength(2);
    const top = measures().top_sessions.value?.find((t) => t.session === "T-1");
    expect(top?.new_tokens).toBe(900);
    expect(top?.cached_tokens).toBe(12000);
  });
});

describe("the window", () => {
  test("holds 7 daily values for every measure, and a window of 3 days holds 3", () => {
    for (const x of all(measures())) expect(x.daily).toHaveLength(7);
    const three = computeMeasures(input, end, 3);
    for (const x of all(three)) expect(x.daily).toHaveLength(3);
    const prompts = (m: Measures) => all(m).find((x) => x.name === "owner_prompt_count")?.value;
    expect(prompts(three)).toBe(4);
    expect(prompts(measures())).toBe(9);
  });

  test("an empty input is no data in every measure, never 0", () => {
    const empty = computeMeasures(
      { events: [], sessions: [], messages: [], turns: [], cardRepos: {}, machineRepos: {} },
      end,
      days,
    );
    for (const x of all(empty)) {
      expect([x.name, x.value]).toEqual([x.name, null]);
      expect(x.daily.every((d) => d === null)).toBe(true);
    }
  });
});

describe("a reading is the same whenever it is made", () => {
  const HOUR = 3_600_000;

  test("a stop of the last hour is not counted before its hour has passed", () => {
    const stop = {
      at: end - 30 * 60_000,
      kind: "session.exit",
      data: { session: "S-g", name: "eng:C7", card: "C7", reason: "stop", rule: "waiting" },
    };
    const last = (m: Measures) =>
      all(m)
        .find((x) => x.name === "stops_with_no_restart")
        ?.daily.at(-1);
    expect(last(measures({ ...input, events: [...input.events, stop] }))).toBe(1);
    const later = computeMeasures(
      { ...input, events: [...input.events, stop] },
      end + 2 * HOUR,
      days,
    );
    expect(last(later)).toBe(2);
  });

  test("tokens a session used after the end of the report do not change it", () => {
    const row = {
      session_id: "S-x",
      role: "engineer",
      card_id: "C1",
      project: "p",
      machine: "m1",
      runtime: "claude",
      status: "gone",
      started_at: end - 5 * HOUR,
      verifier: false,
      tokens: { input: 5000, cache_read: 0, cache_write: 0, output: 0 },
    };
    const turn = (at: number, tokens: number) => ({
      session_id: "S-x",
      at,
      input: tokens,
      cache_read: 0,
      cache_write: 0,
      output: 0,
    });
    const withTurns = {
      ...input,
      sessions: [...input.sessions, row],
      turns: [...input.turns, turn(end - 4 * HOUR, 100), turn(end + HOUR, 900)],
    };
    const top = (m: Measures) => m.top_sessions.value?.find((t) => t.session === "S-x");
    expect(top(measures(withTurns))).toBeUndefined();
    const small = computeMeasures(withTurns, end, days);
    expect(small.top_sessions.daily.at(-1)?.find((t) => t.session === "S-x")?.new_tokens).toBe(100);
    const later = computeMeasures(withTurns, end + 2 * HOUR, days);
    expect(later.top_sessions.daily.at(-1)?.find((t) => t.session === "S-x")?.new_tokens).toBe(
      1000,
    );
  });
  test("a session whose turns all come after the end counts nothing, not its stored totals", () => {
    const row = {
      session_id: "S-y",
      role: "engineer",
      card_id: "C1",
      project: "p",
      machine: "m1",
      runtime: "claude",
      status: "gone",
      started_at: end - 5 * HOUR,
      verifier: false,
      tokens: { input: 5000, cache_read: 0, cache_write: 0, output: 0 },
    };
    const turn = {
      session_id: "S-y",
      at: end + HOUR,
      input: 5000,
      cache_read: 0,
      cache_write: 0,
      output: 0,
    };
    const data = { ...input, sessions: [...input.sessions, row], turns: [...input.turns, turn] };
    const seen = (m: Measures) => m.top_sessions.daily.at(-1)?.some((t) => t.session === "S-y");
    expect(seen(computeMeasures(data, end, days))).toBe(false);
    expect(seen(computeMeasures(data, end + 2 * HOUR, days))).toBe(true);
  });
});
