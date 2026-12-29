/**
 * The loss rows of one made-up week, shaped like the rows HQ stored on 2026-12-08 (counts,
 * senders, rules and texts follow the card), as `PatternInput`. `variant` 1 is the same week with
 * every card id, session id, machine name, path and message text replaced, so a test can prove
 * that nothing is keyed to a name: the shape words stay, the names change.
 */
import type { PatternInput } from "../../../src/metrics/patterns.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const END = Date.UTC(2026, 11, 8, 23);

type Event = PatternInput["events"][number];
type Session = PatternInput["sessions"][number];
type Message = PatternInput["messages"][number];

/** The rows being built, and the names of the variant. */
type Build = {
  readonly variant: 0 | 1;
  readonly events: Event[];
  readonly sessions: Session[];
  readonly messages: Message[];
  readonly cards: Set<string>;
  readonly card: (n: number) => string;
  readonly sid: (n: number) => string;
  readonly machine: string;
  readonly path: string;
  readonly add: (at: number, kind: string, data: Event["data"]) => void;
  readonly session: (
    id: string,
    role: string,
    card: string | null,
    verifier: boolean,
    at: number,
    tokens?: number | null,
  ) => void;
};

function builder(variant: 0 | 1): Build {
  const events: Event[] = [];
  const sessions: Session[] = [];
  const cards = new Set<string>();
  const machine = variant === 0 ? "mach-a" : "quark-b";
  return {
    variant,
    events,
    sessions,
    messages: [],
    cards,
    machine,
    path: variant === 0 ? "/home/dev/work/one" : "/srv/zz/tree",
    card: (n) => {
      const id = variant === 0 ? `FRX-${100 + n}` : `ZQ-${900 + n}`;
      cards.add(id);
      return id;
    },
    sid: (n) => (variant === 0 ? `s${n}a9f3c` : `sess_${n}_x7`),
    add: (at, kind, data) => {
      events.push({ id: events.length + 1, at, kind, data });
    },
    session: (id, role, card, verifier, at, tokens = null) => {
      sessions.push({
        session_id: id,
        role,
        card_id: card,
        project: "p",
        machine,
        runtime: "claude",
        status: "gone",
        started_at: at,
        verifier,
        tokens,
      });
    },
  };
}

/** 170 tick.pick rows in 30 minutes on 7 cards with one reason, and 3 empty slots. */
function skips(b: Build, o: FixtureOptions = {}): void {
  const minutes = o.skipMinutes ?? 30;
  const t0 = END - 3 * DAY;
  b.add(t0 - DAY, "capacity.set", { machine: b.machine, slots: 3 });
  const milestone = b.variant === 0 ? "Alpha 3" : "Zeta 9";
  for (let i = 0; i < 170; i++) {
    const card = b.card(i % 7);
    b.add(t0 + Math.round((i * minutes * MIN) / 169), "tick.pick", {
      project: "p",
      card,
      path: "scheduler",
      outcome: "left-focus",
      reason: `card ${card} is outside the focus milestone ${milestone}`,
      role_action: "start",
    });
  }
}

/** 6 verifiers on one commit of one card with no verdict, and 1 of another card with one. */
function noResult(b: Build, o: FixtureOptions = {}): void {
  const t1 = END - 5 * DAY;
  const commit = b.variant === 0 ? "9f3c2ab81d" : "70e1c4d5a2";
  const card = b.card(20);
  for (let i = 0; i < 6; i++) {
    const id = b.sid(10 + i);
    const at = t1 + i * 10 * MIN;
    b.session(id, "engineer", card, true, at, (o.verifierTokens ?? 1000) * (i + 1));
    b.add(at, "verify.started", { card, commit, round: 1, seq: 1, session: id });
    b.add(at + 40_000, "session.exit", {
      session: id,
      name: `eng:${card}`,
      card,
      reason: "exited",
    });
  }
  const ok = b.sid(30);
  const other = b.card(21);
  b.session(ok, "engineer", other, true, t1);
  b.add(t1, "verify.started", { card: other, commit, round: 1, seq: 1, session: ok });
  b.add(t1 + 30_000, "pmv.verdict", { card: other, commit, verdict: "PASS", session: ok });
  b.add(t1 + 40_000, "session.exit", {
    session: ok,
    name: `eng:${other}`,
    card: other,
    reason: "exited",
  });
}

/** 3 stops of one card by one rule, each in a full gate run; 1 stop of another card with no run. */
function stopsInGate(b: Build): void {
  const t2 = END - 4 * DAY;
  const card = b.card(22);
  for (let i = 0; i < 3; i++) {
    const id = b.sid(40 + i);
    const start = t2 + i * 2 * HOUR;
    b.session(id, "engineer", card, false, start);
    b.add(start + 20 * MIN, "session.exit", {
      session: id,
      card,
      reason: "tick",
      rule: "waiting-session",
      why: "waits for its check",
    });
    b.add(start + 60 * MIN, "verify.attempt", {
      card,
      stage: "full",
      outcome: "passed",
      duration_ms: 50 * MIN,
      tree: `t${b.variant}${i}`,
    });
  }
  const lone = b.sid(50);
  const other = b.card(23);
  b.session(lone, "engineer", other, false, t2);
  b.add(t2 + 3 * HOUR, "session.exit", {
    session: lone,
    card: other,
    reason: "tick",
    rule: "waiting-session",
    why: "waits",
  });
}

/**
 * Gate time as the card reports HQ's week: 128.3 hours in all, of which 34.7 hours are 249 full
 * runs that failed on tests (47 of them on one tree of one card, 46 repeats), 60 hours are 120
 * full runs that passed (the 3 runs of the stops case add 2.5 hours), and 31.1 hours are 311
 * static runs that passed.
 */
function gateTime(b: Build): void {
  const t3 = END - 2 * DAY;
  const run = (i: number, card: number, data: Event["data"]) =>
    b.add(t3 + i * MIN, "verify.attempt", { card: b.card(card), ...data });
  for (let i = 0; i < 120; i++)
    run(i, 100 + (i % 100), {
      stage: "full",
      outcome: "passed",
      duration_ms: 30 * MIN,
      tree: `p${b.variant}${i}`,
    });
  // 249 runs of 34.7 hours: 501 686 ms each, and the first one 186 ms longer.
  for (let i = 0; i < 249; i++)
    run(i, i < 47 ? 300 : 300 + (i % 100), {
      stage: "full",
      outcome: "failed",
      error_code: "tests-failed",
      duration_ms: 501_686 + (i === 0 ? 186 : 0),
      tree: i < 47 ? `same${b.variant}` : `f${b.variant}${i}`,
    });
  for (let i = 0; i < 311; i++)
    run(i, 500 + (i % 100), {
      stage: "static",
      outcome: "passed",
      duration_ms: 6 * MIN,
      tree: `s${b.variant}${i}`,
    });
}

/** One error text 12 times. */
function errors(b: Build): void {
  for (let i = 0; i < 12; i++) {
    const card = b.card(60 + i);
    b.add(END - DAY + i * MIN, "tick.error", {
      project: "p",
      card,
      stage: "record",
      error: `cannot clean ${b.path}/${i} for ${card} after "${i}" tries`,
    });
  }
}

/**
 * 241 messages to the owner: 81 SUMMARY from the chief of staff role, 64 BLOCKED from devd (53 of
 * them in 8 groups of one text), 17 from the chief of staff with first word devd, 79 mixed.
 */
function ownerWindow(b: Build): void {
  const em = b.sid(70);
  b.session(em, "em", null, false, END - 6 * DAY);
  const say = (from: string, text: string, kind: string | null = null) => {
    const id = b.messages.length + 1;
    b.messages.push({
      id,
      at: END - 5 * DAY + id * MIN,
      from,
      to: "owner",
      label: kind,
      text,
      card: null,
    });
  };
  for (let i = 0; i < 81; i++) say(em, `SUMMARY: ${b.card(i)} landed at ${b.path}/${i}`);
  [23, 10, 5, 4, 4, 3, 2, 2].forEach((n, g) => {
    for (let i = 0; i < n; i++) say("devd", `BLOCKED ${b.card(g)} waits on the owner for key ${g}`);
  });
  for (let i = 0; i < 11; i++)
    say("devd", `BLOCKED ${b.card(200 + i)} needs a decision, note ${i}`);
  for (let i = 0; i < 17; i++) say(em, `devd restarted ${b.card(i)} at ${b.path}`);
  for (let i = 0; i < 79; i++)
    say(
      i % 2 === 0 ? "poll" : "tick",
      `W${i}ord${b.variant} ${b.card(i)}`,
      i < 27 ? "retro-summary" : null,
    );
}

/** A day whose patterns are all below every number of the size of a finding. */
function below(b: Build): void {
  // 19 messages from the chief of staff, 3.9 idle slot-hours, 4.9 gate hours.
  skips(b, { skipMinutes: 78 });
  const t3 = END - 2 * DAY;
  for (let i = 0; i < 49; i++)
    b.add(t3 + i * MIN, "verify.attempt", {
      card: b.card(500 + (i % 20)),
      stage: "static",
      outcome: "passed",
      duration_ms: 6 * MIN,
      tree: `b${b.variant}${i}`,
    });
  for (let i = 0; i < 19; i++)
    b.messages.push({
      id: i + 1,
      at: END - 5 * DAY + i * MIN,
      from: "em",
      to: "owner",
      label: null,
      text: `devd restarted ${b.card(i)} at ${b.path}`,
      card: null,
    });
}

/** What a fixture holds: `only` names the parts it keeps; the numbers scale two of them. */
export type FixtureOptions = {
  readonly only?: readonly string[];
  /** The minutes the skip rows span; the cost is 3 empty slots for that time. Default 30. */
  readonly skipMinutes?: number;
  /** The tokens of the first verifier of the no-result part; the others are multiples. */
  readonly verifierTokens?: number;
};

const PARTS: Readonly<Record<string, (b: Build, o: FixtureOptions) => void>> = {
  skips,
  noResult,
  stopsInGate,
  gateTime,
  errors,
  ownerWindow,
  below,
};

export function patternFixture(variant: 0 | 1 = 0, options: FixtureOptions = {}): PatternInput {
  const b = builder(variant);
  const names = options.only ?? Object.keys(PARTS).filter((n) => n !== "below");
  for (const name of names) PARTS[name]?.(b, options);
  return { events: b.events, sessions: b.sessions, messages: b.messages, cards: [...b.cards] };
}
