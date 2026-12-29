/**
 * The loss patterns of the retro: repeated rows of one source with one shape, counted with the
 * cost they waste. One table (`SOURCES`) lists each source, how it reads its rows, and how it
 * costs a group of them, so a new source is one entry. The rules hold no card, project, machine
 * or message text: a shape is made of the structured fields of the row, and of the first words of
 * a free text once every id, path, number and quoted string is removed.
 * `computePatterns` is pure: rows and events in, patterns out, no clock and no model call.
 */
import { createHash } from "node:crypto";
import type { Store } from "../core/store.ts";
import {
  buildFleet,
  FLEET_EVENT_KINDS,
  FLEET_READ_DAYS,
  type FleetEvent,
  type FleetSession,
} from "./fleet.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A group is a pattern with this many rows, or this many rows on one card. */
export const MIN_ROWS = 10;
export const MIN_ROWS_ON_CARD = 3;
/** The patterns of each unit that the report keeps. */
export const TOP_PER_UNIT = 5;
const SAMPLES = 5;
export const PATTERN_DAYS = 7;

/** What a loss wastes. `UNITS` is the order of the report. */
export type Unit = "idle_slot_hours" | "gate_hours" | "session_minutes" | "tokens" | "messages";
export const UNITS: readonly Unit[] = [
  "idle_slot_hours",
  "gate_hours",
  "session_minutes",
  "tokens",
  "messages",
];
export type Costs = Partial<Record<Unit, number | null>>;

/** One stored row that a pattern points at: an event or a message. */
export type SampleRow = { readonly table: "events" | "messages"; readonly id: number };

export type Pattern = {
  readonly id: string;
  readonly source: string;
  readonly shape: readonly string[];
  readonly count: number;
  /** The unit of `cost`: the first unit of `costs`. */
  readonly unit: Unit;
  /** The cost in `unit`; null is "no data". */
  readonly cost: number | null;
  readonly costs: Costs;
  /** Further figures of the group, such as minutes or repeats. */
  readonly detail: Readonly<Record<string, number>>;
  readonly days: readonly string[];
  readonly cards: { readonly count: number; readonly samples: readonly string[] };
  readonly sessions: { readonly count: number; readonly samples: readonly string[] };
  readonly first: string;
  readonly last: string;
  readonly samples: readonly SampleRow[];
};

export type PatternReport = {
  readonly end: string;
  readonly days: number;
  readonly patterns: readonly Pattern[];
  /** Messages to the owner: all of them, those in the two largest patterns, and the repeats. */
  readonly owner_window: {
    readonly rows: number;
    readonly top_two: number;
    readonly repeats: number;
  } | null;
  /** Full gate runs repeated on a tree of a card that an earlier run already covered. */
  readonly gate_repeats: {
    readonly runs: number;
    readonly hours: number;
    readonly samples: readonly SampleRow[];
  } | null;
};

/** Everything `computePatterns` reads. Plain data, so a fixture can hold it. */
export type PatternInput = {
  readonly events: readonly (FleetEvent & { readonly id: number })[];
  readonly sessions: readonly (FleetSession & {
    readonly verifier: boolean;
    readonly tokens: number | null;
  })[];
  readonly messages: readonly {
    readonly id: number;
    readonly at: number;
    readonly from: string;
    readonly to: string;
    readonly label: string | null;
    readonly text: string;
    readonly card: string | null;
  }[];
  /** The ids of the cards the store holds; a text shape drops them. */
  readonly cards: readonly string[];
};

type Window = { readonly from: number; readonly to: number };

/** One loss row: where it is stored, who it touched, and the shape that groups it. */
type Row = {
  readonly source: string;
  readonly shape: readonly string[];
  readonly at: number;
  readonly sample: SampleRow;
  readonly card: string | null;
  readonly session: string | null;
  /** The source's own fields that its cost reads. */
  readonly of: Readonly<Record<string, unknown>>;
};

type Ctx = {
  readonly input: PatternInput;
  readonly win: Window;
  readonly events: readonly (FleetEvent & { readonly id: number })[];
  readonly inWin: (kind: string) => (FleetEvent & { readonly id: number })[];
  readonly session: (id: string | null) => PatternInput["sessions"][number] | undefined;
  readonly shapeOfText: (text: string) => string;
};

type Cost = { readonly costs: Costs; readonly detail?: Record<string, number> };

type Source = {
  readonly name: string;
  readonly rows: (c: Ctx) => Row[];
  readonly cost: (rows: readonly Row[], c: Ctx) => Cost;
};

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const round = (n: number, places = 2): number => {
  const k = 10 ** places;
  return Math.round(n * k) / k;
};
const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
const isoOf = (at: number): string => new Date(at).toISOString();

const CARD_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const HEX_ID = /^[0-9a-f]{7,}$/i;
const NUMBER = /^[\d.,:%/+-]+(ms|s|m|h|d|kb|mb|gb)?$/i;
const SHAPE_WORDS = 4;

/**
 * The first 4 words of a free text once quoted strings, paths, ids and numbers are removed.
 * `ids` holds the card ids and session ids that the store knows.
 */
export function textShape(text: string, ids: ReadonlySet<string>): string {
  const bare = text.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, " ");
  const words = bare
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(
      (w) =>
        w !== "" &&
        !w.includes("/") &&
        !w.includes("\\") &&
        !ids.has(w) &&
        !CARD_ID.test(w) &&
        !HEX_ID.test(w) &&
        !NUMBER.test(w),
    );
  return words.slice(0, SHAPE_WORDS).join(" ");
}

/** The first word of a message: the characters before whitespace, one trailing colon removed. */
export function firstWord(text: string): string {
  const word = text.trimStart().split(/\s/, 1)[0] ?? "";
  return word.endsWith(":") ? word.slice(0, -1) : word;
}

const SELF_SENDERS = new Set(["devd", "tick", "poll", "owner", "lead"]);

/** The fleet report's empty slot-minutes of a span, as hours; null when no capacity covers it. */
function idleSlotHours(c: Ctx, from: number, to: number): number | null {
  const { input } = c;
  // The free slot time is the same with or without the card and machine repos: they only move
  // minutes between the preventable and the unknown empty figures, and both are added below.
  const totals = buildFleet({
    window: { start: from, end: Math.max(to, from + 1) },
    events: c.events,
    sessions: input.sessions,
    cardClasses: new Map(),
    turns: [],
    pricer: { price: () => null, provider: () => "none" },
    capacity: c.events
      .filter((e) => e.kind === "capacity.set" && typeof e.data.slots === "number")
      .map((e) => ({
        at: e.at,
        slots: Number(e.data.slots),
        ...(typeof e.data.machine === "string" ? { machine: e.data.machine } : {}),
      })),
    version: "",
  }).totals;
  if (totals.configured_slot_hours === 0 && totals.unknown_capacity_hours > 0) return null;
  const empty = totals.empty_slot_minutes;
  const minutes =
    totals.preventable_slot_minutes + empty.owner_hold + empty.dependency_wait + empty.unknown;
  return round(minutes / 60, 2);
}

const eventRow = (
  source: string,
  shape: readonly string[],
  e: FleetEvent & { readonly id: number },
  of: Record<string, unknown> = {},
): Row => ({
  source,
  shape,
  at: e.at,
  sample: { table: "events", id: e.id },
  card: str(e.data.card),
  session: str(e.data.session),
  of,
});

/** A tick rule's stop: the exit of a session by a rule, and a wait stop. */
function stopRows(c: Ctx): Row[] {
  const exits = c.inWin("session.exit").flatMap((e) => {
    const rule = str(e.data.rule);
    return rule === null ? [] : [eventRow("stops", [rule], e)];
  });
  const waits = c.inWin("tick.wait-stop").map((e) => eventRow("stops", ["wait-stop"], e));
  return [...exits, ...waits];
}

type Attempt = {
  readonly id: number;
  readonly at: number;
  readonly card: string;
  readonly stage: string;
  readonly ms: number;
};

const attemptsOf = (events: readonly (FleetEvent & { readonly id: number })[]): Attempt[] =>
  events.flatMap((e) => {
    const card = str(e.data.card);
    const ms = num(e.data.duration_ms);
    return e.kind === "verify.attempt" && card !== null && ms !== null
      ? [{ id: e.id, at: e.at, card, stage: str(e.data.stage) ?? "full", ms }]
      : [];
  });

/** The first restart of a stopped session or card after `row`: a resume, or a new session. */
function nextRestart(
  row: Row,
  restarts: readonly FleetEvent[],
  sessions: PatternInput["sessions"],
  until: number,
): { at: number; person: boolean } | null {
  const next = [
    ...restarts
      .filter((e) => e.at > row.at && row.session !== null && e.data.session === row.session)
      .map((e) => ({ at: e.at, person: byPerson(e) })),
    ...sessions
      .filter(
        (s) =>
          row.card !== null &&
          s.card_id === row.card &&
          s.started_at > row.at &&
          s.started_at <= until,
      )
      .map((s) => ({ at: s.started_at, person: false })),
  ];
  return next.sort((a, b) => a.at - b.at)[0] ?? null;
}

/** The resume events of the window. */
const restartsOf = (c: Ctx): FleetEvent[] =>
  c.events.filter(
    (e) =>
      e.kind === "session.resume" ||
      e.kind === "session.auto-resume" ||
      e.kind === "tick.wait-resume",
  );

/** The minutes from each row to the next restart of its card, and the restarts a person made. */
function minutesToRestart(rows: readonly Row[], c: Ctx): { minutes: number; people: number } {
  const restarts = restartsOf(c);
  let ms = 0;
  let people = 0;
  for (const row of rows) {
    const next = nextRestart(row, restarts, c.input.sessions, c.win.to);
    ms += (next?.at ?? c.win.to) - row.at;
    if (next?.person === true) people += 1;
  }
  return { minutes: round(ms / MINUTE, 1), people };
}

/** The length of the union of intervals, in ms. */
function unionMs(spans: readonly (readonly [number, number])[]): number {
  let total = 0;
  let end = -Infinity;
  for (const [from, to] of [...spans].sort((x, y) => x[0] - y[0])) {
    total += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return total;
}

/** True when a person made the resume: the event names a `by` other than the tick. */
function byPerson(e: FleetEvent): boolean {
  const by = str(e.data.by);
  return e.kind === "session.resume" && by !== null && by !== "tick" && by !== "unknown";
}

const SOURCES: readonly Source[] = [
  {
    name: "skips",
    rows: (c) => [
      ...c.inWin("tick.pick").flatMap((e) => {
        const outcome = str(e.data.outcome) ?? "none";
        return outcome === "start" || outcome === "resume"
          ? []
          : [eventRow("skips", [outcome, c.shapeOfText(String(e.data.reason ?? ""))], e)];
      }),
      ...c
        .inWin("tick.not-started")
        .map((e) =>
          eventRow("skips", ["not-started", c.shapeOfText(String(e.data.reason ?? ""))], e),
        ),
    ],
    cost: (rows, c) => {
      const from = rows.reduce((n, r) => Math.min(n, r.at), Infinity);
      const to = rows.reduce((n, r) => Math.max(n, r.at), 0);
      return { costs: { idle_slot_hours: idleSlotHours(c, from, to) } };
    },
  },
  {
    name: "errors",
    rows: (c) =>
      ["tick.error", "tick.deferral", "session.resume-refused"].flatMap((kind) =>
        c
          .inWin(kind)
          .map((e) =>
            eventRow(
              "errors",
              [
                kind,
                str(e.data.stage) ?? "none",
                c.shapeOfText(String(e.data.error ?? e.data.reason ?? "")),
              ],
              e,
            ),
          ),
      ),
    cost: (rows) => {
      const spans = new Map<string, { lo: number; hi: number }>();
      for (const r of rows) {
        const span = spans.get(r.card ?? "") ?? { lo: r.at, hi: r.at };
        spans.set(r.card ?? "", { lo: Math.min(span.lo, r.at), hi: Math.max(span.hi, r.at) });
      }
      const ms = [...spans.values()].reduce((n, s) => n + s.hi - s.lo, 0);
      return { costs: { session_minutes: round(ms / MINUTE, 1) } };
    },
  },
  {
    name: "stops",
    rows: stopRows,
    cost: (rows, c) => {
      const { minutes, people } = minutesToRestart(rows, c);
      return { costs: { session_minutes: minutes }, detail: { resumed_by_person: people } };
    },
  },
  {
    name: "stops during own work",
    rows: (c) => {
      const attempts = attemptsOf(c.events);
      return stopRows(c).flatMap((stop) => {
        const run = attempts.find(
          (a) => a.card === stop.card && stop.at >= a.at - a.ms && stop.at <= a.at,
        );
        return run === undefined
          ? []
          : [
              {
                ...stop,
                source: "stops during own work",
                shape: [...stop.shape, run.stage],
                of: { attempt: run.id, end: run.at },
              },
            ];
      });
    },
    cost: (rows, c) => {
      // Each stop lasts until its card restarts or the gate run ends: the minutes of the run
      // with no session to read it. Stops of one run that overlap count once.
      const restarts = restartsOf(c);
      const runs = new Map<unknown, [number, number][]>();
      for (const r of rows) {
        const end = Number(r.of.end);
        const to = Math.min(nextRestart(r, restarts, c.input.sessions, c.win.to)?.at ?? end, end);
        runs.set(r.of.attempt, [...(runs.get(r.of.attempt) ?? []), [r.at, to]]);
      }
      const ms = [...runs.values()].reduce((n, spans) => n + unionMs(spans), 0);
      return {
        costs: { session_minutes: round(ms / MINUTE, 1) },
        detail: { gate_minutes: round(ms / MINUTE, 1) },
      };
    },
  },
  {
    name: "no-result sessions",
    rows: (c) => {
      const verdicts = new Set(
        c.events.filter((e) => e.kind === "pmv.verdict").map((e) => str(e.data.session)),
      );
      const started = new Map(
        c.events
          .filter((e) => e.kind === "verify.started")
          .map((e) => [str(e.data.session), str(e.data.commit)]),
      );
      return c.inWin("session.exit").flatMap((e) => {
        const id = str(e.data.session);
        const s = c.session(id);
        if (id === null || s === undefined || !s.verifier || verdicts.has(id)) return [];
        const row = eventRow(
          "no-result sessions",
          [str(e.data.reason) ?? "none", str(e.data.rule) ?? "none"],
          e,
        );
        return [
          {
            ...row,
            card: s.card_id,
            of: { start: s.started_at, tokens: s.tokens ?? 0, commit: started.get(id) ?? "" },
          },
        ];
      });
    },
    cost: (rows) => {
      const ms = rows.reduce((n, r) => n + Math.max(0, r.at - Number(r.of.start)), 0);
      const tokens = rows.reduce((n, r) => n + Number(r.of.tokens), 0);
      const perCommit = new Map<string, number>();
      for (const r of rows) {
        const key = `${r.card}\n${String(r.of.commit)}`;
        perCommit.set(key, (perCommit.get(key) ?? 0) + 1);
      }
      return {
        costs: { session_minutes: round(ms / MINUTE, 1), tokens },
        detail: { starts_per_commit: Math.max(...perCommit.values()) },
      };
    },
  },
  {
    name: "gate time",
    rows: (c) =>
      c.inWin("verify.attempt").flatMap((e) => {
        const ms = num(e.data.duration_ms);
        return ms === null
          ? []
          : [
              eventRow(
                "gate time",
                [
                  str(e.data.stage) ?? "none",
                  str(e.data.outcome) ?? "none",
                  str(e.data.error_code) ?? "none",
                ],
                e,
                { ms, tree: str(e.data.tree) ?? "" },
              ),
            ];
      }),
    cost: (rows, c) => {
      const repeats = repeatRows(
        c,
        rows.map((r) => r.sample.id),
      );
      const hours = rows.reduce((n, r) => n + Number(r.of.ms), 0) / HOUR;
      return {
        costs: { gate_hours: round(hours) },
        detail: {
          repeat_runs: repeats.length,
          repeat_hours: round(repeats.reduce((n, r) => n + r.ms, 0) / HOUR),
        },
      };
    },
  },
  {
    name: "owner window",
    rows: ownerRows,
    cost: (rows) => {
      const texts = new Set(rows.map((r) => String(r.of.text)));
      return { costs: { messages: rows.length }, detail: { repeats: rows.length - texts.size } };
    },
  },
];

/** The runs of `ids` that an earlier run of the same stage, card and tree already covered. */
function repeatRows(c: Ctx, ids: readonly number[]): { id: number; ms: number }[] {
  const wanted = new Set(ids);
  const seen = new Set<string>();
  const out: { id: number; ms: number }[] = [];
  for (const e of c.inWin("verify.attempt")) {
    const ms = num(e.data.duration_ms);
    const tree = str(e.data.tree);
    const card = str(e.data.card);
    if (ms === null || tree === null || card === null) continue;
    const key = `${str(e.data.stage) ?? ""}\n${card}\n${tree}`;
    if (seen.has(key) && wanted.has(e.id)) out.push({ id: e.id, ms });
    seen.add(key);
  }
  return out;
}

/** The owner-window rows: the messages to `owner`, by sender role, kind and first word. */
function ownerRows(c: Ctx): Row[] {
  return c.input.messages
    .filter((m) => m.to === "owner" && m.at >= c.win.from && m.at <= c.win.to)
    .map((m): Row => {
      const session = c.session(m.from);
      const role =
        session !== undefined
          ? session.role
          : SELF_SENDERS.has(m.from)
            ? m.from
            : (m.from.split(":")[0] ?? m.from);
      return {
        source: "owner window",
        shape: [role, m.label ?? "none", firstWord(m.text)],
        at: m.at,
        sample: { table: "messages", id: m.id },
        card: m.card,
        session: session === undefined ? null : m.from,
        of: { text: m.text },
      };
    });
}

type Group = { readonly source: Source; readonly shape: readonly string[]; readonly rows: Row[] };

const idOf = (source: string, shape: readonly string[]): string =>
  createHash("sha256")
    .update([source, ...shape].join("\n"))
    .digest("hex")
    .slice(0, 12);

function ctxOf(input: PatternInput, win: Window): Ctx {
  const known = new Set([...input.sessions.map((s) => s.session_id), ...input.cards]);
  const bySession = new Map(input.sessions.map((s) => [s.session_id, s]));
  return {
    input,
    win,
    events: input.events.filter((e) => e.at <= win.to),
    inWin: (kind) =>
      input.events.filter((e) => e.kind === kind && e.at >= win.from && e.at <= win.to),
    session: (id) => (id === null ? undefined : bySession.get(id)),
    shapeOfText: (text) => textShape(text, known),
  };
}

/** Every group of loss rows of the window, with no threshold. */
function groupsOf(input: PatternInput, win: Window): { groups: Group[]; ctx: Ctx } {
  const ctx = ctxOf(input, win);
  const groups = new Map<string, Group>();
  for (const source of SOURCES) {
    for (const row of source.rows(ctx)) {
      const key = idOf(source.name, row.shape);
      const group = groups.get(key) ?? { source, shape: row.shape, rows: [] };
      group.rows.push(row);
      groups.set(key, group);
    }
  }
  return { groups: [...groups.values()], ctx };
}

const isPattern = (g: Group): boolean => {
  if (g.rows.length >= MIN_ROWS) return true;
  const perCard = new Map<string, number>();
  for (const r of g.rows) if (r.card !== null) perCard.set(r.card, (perCard.get(r.card) ?? 0) + 1);
  return Math.max(0, ...perCard.values()) >= MIN_ROWS_ON_CARD;
};

function patternOf(g: Group, ctx: Ctx): Pattern {
  const rows = [...g.rows].sort((a, b) => a.at - b.at || a.sample.id - b.sample.id);
  const { costs, detail } = g.source.cost(rows, ctx);
  const unit = UNITS.find((u) => u in costs) ?? "messages";
  const distinct = (pick: (r: Row) => string | null): string[] => [
    ...new Set(rows.flatMap((r) => pick(r) ?? [])),
  ];
  const cards = distinct((r) => r.card);
  const sessions = distinct((r) => r.session);
  const first = rows[0];
  if (first === undefined) throw new Error("a pattern group holds no row");
  const last = rows.at(-1) ?? first;
  return {
    id: idOf(g.source.name, g.shape),
    source: g.source.name,
    shape: g.shape,
    count: rows.length,
    unit,
    cost: costs[unit] ?? null,
    costs,
    detail: detail ?? {},
    days: [...new Set(rows.map((r) => dayOf(r.at)))],
    cards: { count: cards.length, samples: cards.slice(0, SAMPLES) },
    sessions: { count: sessions.length, samples: sessions.slice(0, SAMPLES) },
    first: isoOf(first.at),
    last: isoOf(last.at),
    samples: [first.sample, ...(last === first ? [] : [last.sample])],
  };
}

/** The costs of a pattern in `unit`, largest first; "no data" sorts last. */
const byCost = (unit: Unit) => (a: Pattern, b: Pattern) =>
  (b.costs[unit] ?? -1) - (a.costs[unit] ?? -1) || b.count - a.count || a.id.localeCompare(b.id);

/** The patterns of the window that ends at `end`: the 5 largest of each unit. */
export function computePatterns(
  input: PatternInput,
  end: number,
  days = PATTERN_DAYS,
): PatternReport {
  const win = { from: end - days * DAY, to: end };
  const { groups, ctx } = groupsOf(input, win);
  const owner = ownerRows(ctx);
  const all = groups.filter(isPattern).map((g) => patternOf(g, ctx));
  const chosen = new Map<string, Pattern>();
  const listed: Pattern[] = [];
  for (const unit of UNITS) {
    const top = all
      .filter((p) => unit in p.costs)
      .sort(byCost(unit))
      .slice(0, TOP_PER_UNIT);
    for (const p of top) {
      if (chosen.has(p.id)) continue;
      chosen.set(p.id, p);
      listed.push(p);
    }
  }
  const ownerPatterns = listed.filter((p) => p.source === "owner window").sort(byCost("messages"));
  const repeats = repeatRows(
    ctx,
    ctx
      .inWin("verify.attempt")
      .filter((e) => str(e.data.stage) === "full")
      .map((e) => e.id),
  );
  return {
    end: isoOf(end),
    days,
    patterns: listed,
    owner_window:
      owner.length === 0
        ? null
        : {
            rows: owner.length,
            top_two: ownerPatterns.slice(0, 2).reduce((n, p) => n + p.count, 0),
            repeats: owner.length - new Set(owner.map((r) => String(r.of.text))).size,
          },
    gate_repeats:
      repeats.length === 0
        ? null
        : {
            runs: repeats.length,
            hours: round(repeats.reduce((n, r) => n + r.ms, 0) / HOUR),
            samples: repeats.slice(0, 2).map((r): SampleRow => ({ table: "events", id: r.id })),
          },
  };
}

/** The count and cost of the group with `id` in a window: also a group below the threshold. */
export function shapeCostOf(
  input: PatternInput,
  id: string,
  from: number,
  to: number,
): { count: number; unit: Unit | null; cost: number | null; costs: Costs } {
  const { groups, ctx } = groupsOf(input, { from, to });
  const group = groups.find((g) => idOf(g.source.name, g.shape) === id);
  if (group === undefined) return { count: 0, unit: null, cost: 0, costs: {} };
  const p = patternOf(group, ctx);
  return { count: p.count, unit: p.unit, cost: p.cost, costs: p.costs };
}

const EXTRA_KINDS = [
  "tick.pick",
  "tick.not-started",
  "tick.deferral",
  "tick.error",
  "session.resume-refused",
  "tick.wait-stop",
  "tick.wait-resume",
  "session.auto-resume",
  "verify.attempt",
  "verify.started",
];

/** The rows the patterns read, from the store, for the window that ends at `end`. */
export function readPatternInput(
  store: Pick<Store, "eventsOfKind" | "listSessions" | "listCards" | "messagesOf">,
  end: number,
  days = PATTERN_DAYS,
): PatternInput {
  const since = end - (days + 1) * DAY;
  const seen = new Set<number>();
  const events = [
    ...store.eventsOfKind({ since: end - FLEET_READ_DAYS * 86_400_000 }, ...FLEET_EVENT_KINDS),
    ...store.eventsOfKind({ since }, ...EXTRA_KINDS),
  ]
    .filter((e) => {
      if (e.at > end || seen.has(e.id)) return false;
      seen.add(e.id);
      return true;
    })
    .sort((a, b) => a.at - b.at || a.id - b.id);
  return {
    events,
    sessions: store.listSessions().map((r) => ({
      session_id: r.session_id,
      role: r.role,
      card_id: r.card_id,
      project: r.project,
      machine: r.machine,
      runtime: r.runtime,
      status: r.status,
      started_at: r.started_at,
      verifier: r.verifier === true,
      tokens:
        r.input_tokens == null
          ? null
          : (r.input_tokens ?? 0) + (r.cache_creation_tokens ?? 0) + (r.output_tokens ?? 0),
    })),
    messages: store
      .messagesOf(["owner"])
      .filter(
        (m) => m.to_addr === "owner" && m.created_at >= end - days * DAY && m.created_at <= end,
      )
      .map((m) => ({
        id: m.id,
        at: m.created_at,
        from: m.from_addr,
        to: m.to_addr,
        label: m.message_kind ?? null,
        text: m.text,
        card: m.card_id ?? null,
      })),
    cards: store.listCards().map((c) => c.card_id),
  };
}

/** The pattern report of the window that ends at `end`, read from the store. */
export function patternReport(
  store: Parameters<typeof readPatternInput>[0],
  end: number,
  days = PATTERN_DAYS,
): PatternReport {
  return computePatterns(readPatternInput(store, end, days), end, days);
}

/** The count and cost of one shape id in the window `from` to `to`; see `shapeCostOf`. */
export function shapeCost(
  store: Parameters<typeof readPatternInput>[0],
  id: string,
  from: number,
  to: number,
): ReturnType<typeof shapeCostOf> {
  const days = Math.max(1, Math.ceil((to - from) / DAY));
  return shapeCostOf(readPatternInput(store, to, days), id, from, to);
}

const COST_FORMAT: Record<Unit, string> = {
  idle_slot_hours: "idle slot-hours",
  gate_hours: "gate hours",
  session_minutes: "session minutes",
  tokens: "tokens",
  messages: "messages",
};

/** The lines of the report, grouped by unit; `no patterns` when it holds none. */
export function patternLines(report: PatternReport): string[] {
  if (report.patterns.length === 0) return ["no patterns"];
  const out = [`${report.days} days to ${report.end}`];
  for (const unit of UNITS) {
    const of = report.patterns
      .filter((p) => unit in p.costs)
      .sort(byCost(unit))
      .slice(0, TOP_PER_UNIT);
    if (of.length === 0) continue;
    out.push(`${COST_FORMAT[unit]}:`);
    for (const p of of) {
      const cost = p.costs[unit];
      out.push(
        `  ${cost === null || cost === undefined ? "no data" : cost} ${p.source} [${p.shape.join(" | ")}] x${p.count}, ${p.cards.count} cards, ${p.sessions.count} sessions, ${p.id}`,
      );
    }
  }
  const o = report.owner_window;
  if (o !== null)
    out.push(
      `owner window: ${o.top_two} of ${o.rows} messages in the two largest patterns; ${o.repeats} repeats of an identical text`,
    );
  const g = report.gate_repeats;
  if (g !== null) out.push(`full gate runs repeated on one tree: ${g.runs} runs, ${g.hours} hours`);
  return out;
}
