/** The five numbers of a switch wave in `devd metrics top`, worked out by hand. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { metricsTopCommand } from "../../../src/cli/metrics-top.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import {
  buildTop,
  compareTop,
  DAY_MS,
  displayTop,
  type Guards,
  type TopInput,
  type TopValues,
} from "../../../src/metrics/top.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

export const DAY0 = Date.UTC(2026, 11, 1);
export const END = DAY0 + 2 * DAY_MS;

type Ev = TopInput["history"][number];
const ev = (at: number, kind: string, data: Record<string, string>): Ev => ({ at, kind, data });

const moved = (at: number, card: string): Ev => ev(at, "card.moved", { card, state: "done" });
const verdict = (at: number, card: string, v: string): Ev =>
  ev(at, "pmv.verdict", { card, verdict: v });

/** One engineer session that holds `tokens` new tokens, started at `at`. */
const session = (id: string, card: string, at: number, tokens: number) => ({
  session_id: id,
  role: "engineer",
  card_id: card,
  project: "devd",
  machine: "hq",
  runtime: "claude",
  status: "stopped",
  started_at: at,
  verifier: false,
  tokens: { input: tokens, cache_read: 0, cache_write: 0, output: 0 },
});

type DaySpec = {
  done: number;
  verdicts: readonly string[];
  tokens: number;
  stalls: number;
  standing: number;
};

/** The input for `days.length` days from DAY0, with the given counts on each day. */
export function waveInput(days: readonly DaySpec[], extra: readonly Ev[] = []): TopInput {
  const history: Ev[] = [...extra];
  const sessions: ReturnType<typeof session>[] = [];
  const stalls: number[] = [];
  const standing: number[] = [];
  for (const [k, d] of days.entries()) {
    const at = DAY0 + k * DAY_MS + 3_600_000;
    for (let i = 0; i < d.done; i++) history.push(moved(at + i, `C${k}-${i}`));
    for (const [i, v] of d.verdicts.entries())
      history.push(verdict(at + i, `C${k}-${i % Math.max(d.done, 1)}`, v));
    if (d.tokens > 0) sessions.push(session(`s${k}`, `C${k}-0`, at, d.tokens));
    for (let i = 0; i < d.stalls; i++) stalls.push(at + i);
    for (let i = 0; i < d.standing; i++) standing.push(at + i);
  }
  history.sort((a, b) => a.at - b.at);
  return {
    measures: {
      events: history,
      sessions,
      messages: [],
      turns: [],
      cardRepos: {},
      machineRepos: {},
    },
    history,
    stalls,
    standing,
  };
}

/** The fixture of the first day of the C1 case. */
export const C1_DAY: DaySpec = {
  done: 3,
  verdicts: ["PASS", "PASS", "FAIL", "CANNOT_JUDGE"],
  tokens: 6000,
  stalls: 2,
  standing: 4,
};

/** The report of the base commit for the C1 day twice, recorded before the change: no wave field, `stalled_cards` null. */
const base = {
  end: "2026-12-03T00:00:00.000Z",
  days: [
    {
      day: "2026-12-01",
      throughput: 2,
      autonomy: 0,
      token_efficiency: 3000,
      speed_median: 0,
      speed_p90: 0,
      guards: {
        cache_hit_rate: 0,
        owner_escalations: 0,
        replay_agreement: null,
        harmful_wrong: null,
        reopen_rate: null,
        stalled_cards: null,
        overdue_asks: null,
      },
    },
    {
      day: "2026-12-02",
      throughput: 2,
      autonomy: 0,
      token_efficiency: 3000,
      speed_median: 0,
      speed_p90: 0,
      guards: {
        cache_hit_rate: 0,
        owner_escalations: 0,
        replay_agreement: null,
        harmful_wrong: null,
        reopen_rate: null,
        stalled_cards: null,
        overdue_asks: null,
      },
    },
  ],
  window: {
    throughput: 4,
    autonomy: 0,
    zero_intervention_days: 2,
    token_efficiency: 3000,
    speed_median: 0,
    speed_p90: 0,
    guards: {
      cache_hit_rate: 0,
      owner_escalations: 0,
      replay_agreement: null,
      harmful_wrong: null,
      reopen_rate: null,
      stalled_cards: null,
      overdue_asks: null,
    },
  },
};

const NONE = { done: 0, verdicts: [], tokens: 0, stalls: 0, standing: 0 };
const FIVE: (
  | "done_cards"
  | "cannot_judge_share"
  | "stalls"
  | "tokens_per_done_card"
  | "standing_messages"
)[] = ["done_cards", "cannot_judge_share", "stalls", "tokens_per_done_card", "standing_messages"];

describe("the five numbers", () => {
  test("C1: the fixture day prints the worked-out values", () => {
    const d = displayTop(buildTop(waveInput([C1_DAY]), DAY0 + DAY_MS, 1)).days[0];
    expect(d).toMatchObject({
      done_cards: 3,
      cannot_judge_share: 0.25,
      stalls: 2,
      tokens_per_done_card: 2000,
      standing_messages: 4,
    });
    expect(d?.guards.stalled_cards).toBe(2);
  });

  test("C2: an empty day has null for each; no verdicts gives null, not 0", () => {
    const r = buildTop(waveInput([NONE, { ...C1_DAY, verdicts: [] }]), END, 2);
    for (const k of FIVE) expect(r.days[0]?.[k]).toBeNull();
    expect(r.days[1]?.cannot_judge_share).toBeNull();
    expect(r.days[1]?.done_cards).toBe(3);
  });

  test("C2: only the first move to Done of a card counts, on its first day", () => {
    const done = (at: number, card: string) => ({
      at,
      kind: "card.moved",
      data: { card, state: "done" },
    });
    const early = [done(DAY0 - 5 * DAY_MS, "OLD"), done(DAY0 + 1000, "OLD")];
    const twice = [done(DAY0 + 2000, "TWICE"), done(DAY0 + DAY_MS + 2000, "TWICE")];
    const r = buildTop(waveInput([NONE, NONE], [...early, ...twice]), END, 2);
    expect(r.days.map((d) => d.done_cards)).toEqual([1, 0]);
  });

  test("C3: the existing metrics and guards equal the base commit's; compareTop is unchanged", () => {
    const now = JSON.parse(
      JSON.stringify(displayTop(buildTop(waveInput([C1_DAY, C1_DAY]), END, 2))),
    );
    const strip = (o: { guards: object }) => {
      const rest: Record<string, unknown> = { ...o };
      for (const k of FIVE) delete rest[k];
      const { stalled_cards: _s, ...guards } = { stalled_cards: 0, ...o.guards };
      return { ...rest, guards };
    };
    expect(now.days.map(strip)).toEqual(base.days.map(strip));
    expect(strip(now.window)).toEqual(strip(base.window));
    expect(base.days[0]?.guards.stalled_cards).toBeNull();
    expect(now.days[0].guards.stalled_cards).toBe(2);
    const guards: Guards = {
      cache_hit_rate: 0.5,
      owner_escalations: 4,
      replay_agreement: null,
      harmful_wrong: null,
      reopen_rate: null,
      stalled_cards: null,
      overdue_asks: null,
    };
    const a: TopValues = {
      throughput: 10,
      autonomy: 8,
      token_efficiency: 1000,
      speed_median: 4,
      speed_p90: 9,
      guards,
    };
    const c = compareTop(a, { ...a, throughput: 11 });
    expect(c.verdict).toBe("PASS");
    expect(c.reasons).toEqual([]);
  });

  test("C4: the window ratios come from summed parts, not the mean of daily ratios", () => {
    const days = [
      { done: 1, verdicts: ["PASS", "CANNOT_JUDGE"], tokens: 1000, stalls: 1, standing: 2 },
      {
        done: 3,
        verdicts: ["PASS", "CANNOT_JUDGE", "CANNOT_JUDGE", "CANNOT_JUDGE"],
        tokens: 3000,
        stalls: 3,
        standing: 5,
      },
    ];
    const w = displayTop(buildTop(waveInput(days), END, 2)).window;
    expect(w).toMatchObject({
      done_cards: 4,
      cannot_judge_share: 0.667,
      tokens_per_done_card: 1000,
      stalls: 4,
      standing_messages: 7,
    });
  });
});

describe("devd metrics top reads the store", () => {
  const send = (store: Store, from: string, to: string) =>
    store.addMessage({ type: "message", from, to, text: "x", kind: "session-tell" });

  function run(args: string[], seed: (s: Store, c: FakeClock) => void) {
    const home = homeWith({ projects: {} });
    const clock = new FakeClock(DAY0 + 3_600_000);
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    seed(opened.value, clock);
    opened.value.close();
    let out = "";
    const deps = depsFor(
      { home, clock: new FakeClock(END + 1000) },
      (t) => {
        out += t;
      },
      () => {},
    );
    expect(metricsTopCommand(args, deps)).toBe(0);
    return out;
  }

  test("an empty store prints no data for each of the five, and null in json", () => {
    const text = run(["--days", "2"], () => {});
    expect(text).toContain(
      "done cards no data, CANNOT_JUDGE share no data, stalls no data, tokens per done card no data, standing messages no data",
    );
    const json = JSON.parse(run(["--days", "2", "--json"], () => {}));
    for (const k of FIVE) expect(json.days[0][k]).toBeNull();
  });

  test("events, blockers and messages of the store fill the values", () => {
    const seed = (s: Store) => {
      for (const c of ["A", "B", "C"]) s.appendEvent("card.moved", { card: c, state: "done" });
      for (const v of ["PASS", "FAIL", "PASS", "CANNOT_JUDGE"])
        s.appendEvent("pmv.verdict", { card: "A", verdict: v });
      for (const card of ["A", "B"])
        s.openBlocker({
          card,
          project: "devd",
          cause: "stall",
          detail: "d",
          remedy_kind: "none",
          remedy: "",
          recheck: '{"kind":"holder-answer"}',
        });
      s.openBlocker({
        card: "C",
        project: "devd",
        cause: "other",
        detail: "d",
        remedy_kind: "none",
        remedy: "",
        recheck: '{"kind":"holder-answer"}',
      });
      for (const to of ["em", "em", "tl:devd", "ops", "owner"]) send(s, "eng:A", to);
      send(s, "owner", "em");
    };
    const json = JSON.parse(run(["--days", "2", "--json"], seed));
    expect(json.days[0]).toMatchObject({
      done_cards: 3,
      cannot_judge_share: 0.25,
      stalls: 2,
      standing_messages: 4,
    });
    expect(json.window).toMatchObject({ done_cards: 3, stalls: 2, standing_messages: 4 });
    expect(run(["--days", "2"], seed)).toContain("done cards 3, CANNOT_JUDGE share 0.25, stalls 2");
  });
});
