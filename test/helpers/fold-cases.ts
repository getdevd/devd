/**
 * The stored folds against the code they replaced: per fold, a generator of events of its
 * kinds, today's code (kept here as the reference) and the read of the converted site.
 */
import type { FoldDef } from "../../src/core/fold-state.parser.ts";
import { cardRevsFold } from "../../src/core/folds/card-revs.ts";
import { closeoutsFold } from "../../src/core/folds/closeouts.ts";
import { endedCardsFold } from "../../src/core/folds/ended-cards.ts";
import { escalationsFold } from "../../src/core/folds/escalations.ts";
import { goneChecksFold } from "../../src/core/folds/gone-checks.ts";
import { landingsFold } from "../../src/core/folds/landings.ts";
import { orphanChecksFold } from "../../src/core/folds/orphan-checks.ts";
import { orphanSpellsFold } from "../../src/core/folds/orphan-spells.ts";
import { ownerPushesFold } from "../../src/core/folds/owner-pushes.ts";
import { pushClassesFold } from "../../src/core/folds/push-classes.ts";
import { resumesFold } from "../../src/core/folds/resumes.ts";
import { sessionExitsFold } from "../../src/core/folds/session-exits.ts";
import { tlWakesFold } from "../../src/core/folds/tl-wakes.ts";
import { unsetKeysFold } from "../../src/core/folds/unset-keys.ts";
import type { EventRow, Store } from "../../src/core/store.ts";
import { engineerRevision } from "../../src/tick/card-rev.ts";
import { pendingCards } from "../../src/tick/done.ts";
import { closeoutsOf } from "../../src/tick/finish.ts";
import { groomWakesInHour, wakeSuppressed } from "../../src/tick/tl-wake.ts";
import { unsetKeyReported } from "../../src/tick/unset-keys.ts";
import { pick, type RawEvent } from "./fold-rows.ts";

const T0 = 1_800_000_000_000;
const EVENTS = 2_000;

type R = () => number;
type Data = Record<string, unknown>;

/** A field value: mostly from the pool, sometimes missing, null, a number or an object. */
function val(r: R, pool: readonly unknown[]): unknown {
  const x = r();
  if (x < 0.06) return undefined;
  if (x < 0.1) return null;
  if (x < 0.13) return 7;
  if (x < 0.15) return { nested: [1, "x"] };
  return pick(r, pool);
}

const CARDS = ["A-1", "A-2", "B-3", "MOX-40", "not an id"];
const CONNS = ["c1", "c2", "c3"];
const SESSIONS = ["s1", "s2", "s3", "s4"];
const MACHINES = ["m1", "m2", "m3"];
const NUMS = [1, 2, 3, 4, 5, 6];

export type FoldCase = {
  readonly def: FoldDef<unknown>;
  /** One event of the fold's kinds. */
  readonly gen: (r: R, i: number) => [kind: string, data: Data];
  /** The result of today's code. */
  readonly old: (store: Store) => unknown;
  /** The result of the converted site. */
  readonly neu: (store: Store) => unknown;
};

const entries = <K, V>(m: ReadonlyMap<K, V>) => [...m];

// --- today's code, copied as the reference -------------------------------------------------

const LEGACY_REPORT = /^connection "(.+)": the API key variable .+ is not set$/;
function oldConnectionOf(data: Readonly<Record<string, unknown>>): string | null {
  if (typeof data.connection === "string") return data.connection;
  if (typeof data.error !== "string") return null;
  return LEGACY_REPORT.exec(data.error)?.[1] ?? null;
}
function oldOpenUnsetKeys(store: Store): Set<string> {
  const open = new Set<string>();
  for (const e of store.eventsOfKind("tick.error", "tick.key-clear")) {
    const connection = oldConnectionOf(e.data);
    if (connection === null) continue;
    if (e.kind === "tick.key-clear") open.delete(connection);
    else open.add(connection);
  }
  return open;
}

const textOf = (e: EventRow, field: string): string | null => {
  const v = e.data[field];
  return typeof v === "string" ? v : null;
};
function oldOpenSpells(store: Store) {
  const open = new Map<string, Map<string, { at: number; reason: string }>>();
  for (const e of store.eventsOfKind("tick.orphan-seen", "tick.orphan-clear")) {
    const machine = textOf(e, "machine");
    const session = textOf(e, "session");
    if (machine === null || session === null) continue;
    const spells = open.get(machine) ?? new Map<string, { at: number; reason: string }>();
    if (e.kind === "tick.orphan-seen")
      spells.set(session, { at: e.at, reason: textOf(e, "reason") ?? "" });
    else spells.delete(session);
    open.set(machine, spells);
  }
  return open;
}
function oldLastChecks(store: Store) {
  const last = new Map<string, number>();
  for (const e of store.eventsOfKind("tick.orphan-check")) {
    const machine = textOf(e, "machine");
    if (machine !== null) last.set(machine, e.at);
  }
  return last;
}

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
/** Per card in the old map order: the newest landing and whether a closeout follows it. */
function oldCloseouts(store: Store, connection: string) {
  const byCard = new Map<string, EventRow[]>();
  for (const e of store.eventsOfKind("card.landed", "card.closeout", "card.closeout-failed")) {
    const card = text(e.data.card);
    const c = e.data.connection;
    if (card === null || (c !== undefined && c !== connection)) continue;
    byCard.set(card, [...(byCard.get(card) ?? []), e]);
  }
  return [...byCard].map(([card, events]) => {
    const landed = events.findLast((e) => e.kind === "card.landed");
    const closed =
      landed !== undefined && events.some((e) => e.id > landed.id && e.kind === "card.closeout");
    return [card, landed?.id, landed?.at, closed];
  });
}

function oldPendingCards(store: Store, connection: string): string[] {
  const landed = new Map<string, number>();
  const finished = new Map<string, number>();
  for (const e of store.eventsOfKind("card.landed", "card.finished")) {
    const card = e.data.card;
    if (typeof card !== "string" || e.data.connection !== connection) continue;
    (e.kind === "card.landed" ? landed : finished).set(card, e.id);
  }
  return [...landed].filter(([card, id]) => (finished.get(card) ?? 0) < id).map(([card]) => card);
}
function oldLandedSet(store: Store, connection: string): string[] {
  const landed = new Set<string>();
  for (const e of store.eventsOfKind("card.landed")) {
    if (typeof e.data.card === "string" && e.data.connection === connection)
      landed.add(e.data.card);
  }
  return [...landed];
}

function oldChain(store: Store) {
  const parentOf = new Map<number, number>();
  const escalatedTo = new Set<string>();
  for (const e of store.eventsOfKind("ask.escalated")) {
    escalatedTo.add(`${e.data.message}:${e.data.level}`);
    if (typeof e.data.message === "number" && typeof e.data.ask === "number")
      parentOf.set(e.data.ask, e.data.message);
  }
  return { parentOf, escalatedTo };
}

const idOrUndefined = (v: unknown) => (typeof v === "number" ? v : undefined);
const PUSH_IDS = [1, 2, 3, 4, 5, 6, 7];
function oldOwnerPushes(store: Store) {
  const sent = new Set<number>();
  for (const e of store.eventsOfKind("owner.push"))
    if (typeof e.data.message === "number") sent.add(e.data.message);
  const claimed = new Set<number>();
  for (const e of store.eventsOfKind("owner.push"))
    if (typeof e.data.target === "number") claimed.add(e.data.target);
  const pushed = store.eventsOfKind("owner.push").flatMap((e) => {
    const message = e.data.message;
    return typeof message === "number" ? [[message, idOrUndefined(e.data.telegram)]] : [];
  });
  const first = new Map<number, { at: number; telegram: number | undefined }>();
  const last = new Map<number, number>();
  for (const e of store.eventsOfKind("owner.push")) {
    const { reminder, message } = e.data;
    if (typeof reminder === "number") last.set(reminder, Math.max(last.get(reminder) ?? 0, e.at));
    else if (typeof message === "number" && !first.has(message))
      first.set(message, { at: e.at, telegram: idOrUndefined(e.data.telegram) });
  }
  const askOf = PUSH_IDS.map((telegramId) => {
    let found: number | null = null;
    for (const e of store.eventsOfKind("owner.push")) {
      if (e.data.telegram !== telegramId) continue;
      const ask = typeof e.data.reminder === "number" ? e.data.reminder : e.data.message;
      if (typeof ask === "number") found = ask;
    }
    return found;
  });
  const buttonOf = PUSH_IDS.map((ask) => {
    let found: number | undefined;
    for (const e of store.eventsOfKind("owner.push")) {
      const target = typeof e.data.reminder === "number" ? e.data.reminder : e.data.message;
      if (target === ask && typeof e.data.telegram === "number") found = e.data.telegram;
    }
    return found;
  });
  return {
    sent: [...sent],
    claimed: [...claimed],
    pushed,
    first: entries(first),
    last: entries(last),
    askOf,
    buttonOf,
  };
}

function oldClasses(store: Store) {
  const classes = new Map<number, unknown>();
  for (const e of store.eventsOfKind("owner.push-class"))
    if (typeof e.data.message === "number") classes.set(e.data.message, e.data.class);
  return entries(classes);
}

const timeOf = (e: EventRow): number => (typeof e.data.at === "number" ? e.data.at : e.at);
const NAMES = ["tl:p", "em", "lead", "eng:A-1"];
function oldExits(store: Store) {
  const exits = new Map<string, number>();
  for (const e of store.eventsOfKind("session.exit"))
    if (typeof e.data.session === "string") exits.set(e.data.session, timeOf(e));
  const keys = NAMES.map((address) => {
    let greatest: number | null = null;
    for (const e of store.eventsOfKind("session.exit"))
      if (e.data.name === address && (greatest === null || e.id > greatest)) greatest = e.id;
    return `down:${address}:${greatest ?? "none"}`;
  });
  return { exits: entries(exits), keys };
}

function oldResumes(store: Store) {
  const resumes = store.eventsOfKind("session.resume");
  const noted = store.eventsOfKind("ask.sent");
  const notedIds = new Set(noted.map((e) => e.data.ask));
  return {
    resumes: SESSIONS.map((s) => {
      const e = resumes.findLast((x) => x.data.session === s);
      return e === undefined ? undefined : { id: e.id, at: e.at };
    }),
    noted: NUMS.map((n) => notedIds.has(n)),
  };
}

const SINCE = [T0, T0 + 500_000, T0 + 1_000_000, T0 + 1_500_000, T0 + 3_000_000];
function oldGoneChecked(store: Store) {
  const checked = store.eventsOfKind("session.gone-checked");
  return SESSIONS.flatMap((s) =>
    SINCE.map((since) => checked.some((e) => e.data.session === s && e.at > since)),
  );
}

function oldCardRevs(store: Store) {
  const read = (card: string) => {
    let r = 0;
    for (const e of store.eventsOfKind("card.text-read"))
      if (e.data.card === card && typeof e.data.rev === "number") r = e.data.rev;
    return r;
  };
  const cards = new Set<string>();
  for (const e of store.eventsOfKind("card.text-rev"))
    if (typeof e.data.card === "string") cards.add(e.data.card);
  return { revs: CARDS.map((c) => [read(c)]), cards: [...cards] };
}

/** Today's code (the old `endedCards` read), kept as the reference. */
function oldEnded(store: Store): { card: string; at: number }[] {
  const newest = new Map<string, { at: number; ended: boolean }>();
  for (const e of store.eventsOfKind("card.done", "card.moved")) {
    if (typeof e.data.card !== "string") continue;
    const state = e.data.state;
    newest.set(e.data.card, {
      at: e.at,
      ended: e.kind === "card.done" || state === "done" || state === "canceled",
    });
  }
  return [...newest]
    .filter(([, v]) => v.ended)
    .map(([card, v]) => ({ card, at: v.at }))
    .sort((a, b) => (a.card < b.card ? -1 : 1));
}

const HOUR_MS = 3_600_000;
function oldGroom(events: readonly EventRow[], project: string, now: number): number {
  const acts: { key: string; attempt: unknown; at: number; groom: boolean }[] = [];
  for (const e of events) {
    if (typeof e.data.key !== "string" || !e.data.key.startsWith(`tlwake:${project}:`)) continue;
    if (e.kind === "tick.act") {
      acts.push({
        key: e.data.key,
        attempt: e.data.attempt,
        at: timeOf(e),
        groom: e.data.groom === true,
      });
    } else if (e.kind === "tlwake.failed") {
      const last = acts.findLastIndex((x) => x.key === e.data.key && x.attempt === e.data.attempt);
      if (last >= 0) acts.splice(last, 1);
    }
  }
  return acts.filter((x) => x.groom && now - x.at < HOUR_MS).length;
}
function oldSuppressed(events: readonly EventRow[], key: string, now: number): boolean {
  let act: EventRow | null = null;
  let failedAfter = false;
  for (const e of events) {
    if (typeof e.data.key !== "string" || !e.data.key.startsWith(key)) continue;
    if (e.kind === "tick.act") {
      act = e;
      failedAfter = false;
    } else if (e.kind === "tlwake.failed") failedAfter = true;
  }
  return act !== null && !failedAfter && now - timeOf(act) < 15 * 60_000;
}

const PROJECTS = ["p", "q", "p:x"];
const WAKE_KEYS = [
  "tlwake:p:A-1:m1",
  "tlwake:p:A-1:m2",
  "tlwake:q:B-3:m1",
  "tlwake:p:x:A-2:m1",
  "k",
];
const PREFIXES = ["tlwake:p:A-1:", "tlwake:q:B-3:", "tlwake:p:x:A-2:", "tlwake:p:"];
/**
 * Read times from the newest row on, as on HQ, where a read follows every row it sees: at
 * once, and 20, 50 and 70 minutes later.
 */
const NOWS = [0, 1_200_000, 3_000_000, 4_200_000];
const newestAt = (s: Store) =>
  Math.max(0, ...s.eventsOfKind("tick.act", "tlwake.failed").map((e) => e.at));

// --- the cases -----------------------------------------------------------------------------

export const FOLD_CASES: readonly FoldCase[] = [
  {
    def: unsetKeysFold,
    gen: (r) => {
      const kind = pick(r, ["tick.error", "tick.error", "tick.key-clear"]);
      const legacy = `connection "${pick(r, CONNS)}": the API key variable K is not set`;
      return [kind, { connection: val(r, CONNS), error: val(r, [legacy, "other", legacy]) }];
    },
    old: (s) => [...CONNS, "c4"].filter((c) => oldOpenUnsetKeys(s).has(c)),
    neu: (s) => [...CONNS, "c4"].filter((c) => unsetKeyReported({ store: s }, c)),
  },
  {
    def: orphanSpellsFold,
    gen: (r) => [
      pick(r, ["tick.orphan-seen", "tick.orphan-clear"]),
      {
        machine: val(r, MACHINES),
        session: val(r, SESSIONS),
        reason: val(r, ["no-row", "card-done"]),
      },
    ],
    old: (s) => entries(oldOpenSpells(s)).map(([m, x]) => [m, entries(x)]),
    neu: (s) => entries(s.fold(orphanSpellsFold)).map(([m, x]) => [m, entries(x)]),
  },
  {
    def: orphanChecksFold,
    gen: (r) => ["tick.orphan-check", { machine: val(r, MACHINES) }],
    old: (s) => entries(oldLastChecks(s)),
    neu: (s) => entries(s.fold(orphanChecksFold)),
  },
  {
    def: closeoutsFold,
    gen: (r) => [
      pick(r, ["card.landed", "card.closeout", "card.closeout-failed"]),
      { card: val(r, CARDS), connection: val(r, CONNS) },
    ],
    old: (s) => CONNS.map((c) => oldCloseouts(s, c)),
    neu: (s) =>
      CONNS.map((c) =>
        closeoutsOf(s.fold(closeoutsFold), c).map((x) => [
          x.card,
          x.landed?.id,
          x.landed?.at,
          x.landed !== undefined && x.closeout !== undefined && x.closeout > x.landed.id,
        ]),
      ),
  },
  {
    def: landingsFold,
    gen: (r) => [
      pick(r, ["card.landed", "card.finished"]),
      { card: val(r, CARDS), connection: val(r, CONNS) },
    ],
    old: (s) => CONNS.map((c) => [oldPendingCards(s, c), oldLandedSet(s, c)]),
    neu: (s) =>
      CONNS.map((c) => [
        pendingCards({ store: s }, c),
        [...(s.fold(landingsFold).get(c)?.landed.keys() ?? [])],
      ]),
  },
  {
    def: escalationsFold,
    gen: (r) => [
      "ask.escalated",
      { message: val(r, NUMS), level: val(r, ["em", "lead", "owner"]), ask: val(r, NUMS) },
    ],
    old: (s) => {
      const { parentOf, escalatedTo } = oldChain(s);
      return [entries(parentOf), [...escalatedTo]];
    },
    neu: (s) => {
      const { parentOf, escalatedTo } = s.fold(escalationsFold);
      return [entries(parentOf), [...escalatedTo]];
    },
  },
  {
    def: ownerPushesFold,
    gen: (r) => [
      "owner.push",
      r() < 0.25
        ? {
            reminder: val(r, PUSH_IDS),
            telegram: val(r, PUSH_IDS),
            message: r() < 0.1 ? 3 : undefined,
          }
        : { message: val(r, PUSH_IDS), telegram: val(r, PUSH_IDS), target: val(r, PUSH_IDS) },
    ],
    old: (s) => oldOwnerPushes(s),
    neu: (s) => {
      const f = s.fold(ownerPushesFold);
      return {
        sent: [...new Set(f.pushed.map(([m]) => m))],
        claimed: [...f.claimed],
        pushed: f.pushed,
        first: entries(f.first),
        last: entries(f.lastReminder),
        askOf: PUSH_IDS.map((t) => f.askOfTelegram.get(t) ?? null),
        buttonOf: PUSH_IDS.map((a) => f.telegramOfAsk.get(a)),
      };
    },
  },
  {
    def: pushClassesFold,
    gen: (r) => [
      "owner.push-class",
      { message: val(r, NUMS), class: val(r, ["URGENT", "BLOCKED", "SUMMARY"]) },
    ],
    old: (s) => oldClasses(s),
    neu: (s) => entries(s.fold(pushClassesFold)),
  },
  {
    def: sessionExitsFold,
    gen: (r, i) => [
      "session.exit",
      { session: val(r, SESSIONS), name: val(r, NAMES), at: val(r, [T0 + i * 7, T0]) },
    ],
    old: (s) => oldExits(s),
    neu: (s) => {
      const f = s.fold(sessionExitsFold);
      return {
        exits: entries(f.timeBySession),
        keys: NAMES.map((a) => `down:${a}:${f.idByName.get(a) ?? "none"}`),
      };
    },
  },
  {
    def: resumesFold,
    gen: (r) =>
      r() < 0.5
        ? ["session.resume", { session: val(r, SESSIONS) }]
        : ["ask.sent", { ask: val(r, NUMS), session: val(r, SESSIONS) }],
    old: (s) => oldResumes(s),
    neu: (s) => {
      const f = s.fold(resumesFold);
      return {
        resumes: SESSIONS.map((x) => f.resumeBySession.get(x)),
        noted: NUMS.map((n) => f.notedAsks.has(n)),
      };
    },
  },
  {
    def: goneChecksFold,
    gen: (r) => ["session.gone-checked", { session: val(r, SESSIONS) }],
    old: (s) => oldGoneChecked(s),
    neu: (s) => {
      const checked = s.fold(goneChecksFold);
      return SESSIONS.flatMap((x) =>
        SINCE.map((since) => {
          const at = checked.get(x);
          return at !== undefined && at > since;
        }),
      );
    },
  },
  {
    def: cardRevsFold,
    gen: (r) =>
      r() < 0.6
        ? [
            "card.text-rev",
            { card: val(r, CARDS), rev: val(r, NUMS), hash: val(r, ["h1", "h2", "h3"]) },
          ]
        : ["card.text-read", { card: val(r, CARDS), rev: val(r, NUMS) }],
    old: (s) => oldCardRevs(s),
    neu: (s) => {
      const f = s.fold(cardRevsFold);
      return {
        revs: CARDS.map((c) => [engineerRevision(s, c)]),
        cards: [...f.cards],
      };
    },
  },
  {
    def: endedCardsFold,
    gen: (r) => [
      pick(r, ["card.done", "card.moved", "card.moved"]),
      { card: val(r, CARDS), state: val(r, ["done", "canceled", "todo", "in_progress"]) },
    ],
    old: (s) => oldEnded(s),
    neu: (s) => s.endedCards(),
  },
  {
    def: tlWakesFold,
    gen: (r, i) =>
      r() < 0.75
        ? [
            "tick.act",
            {
              key: val(r, WAKE_KEYS),
              attempt: val(r, ["a1", "a2", "a3"]),
              groom: r() < 0.4,
              at: val(r, [T0 + i * 2_500, T0]),
            },
          ]
        : ["tlwake.failed", { key: val(r, WAKE_KEYS), attempt: val(r, ["a1", "a2", "a3"]) }],
    old: (s) => {
      const events = s.eventsOfKind("tick.act", "tlwake.failed");
      return NOWS.map((later) => newestAt(s) + later).map((now) => [
        PROJECTS.map((p) => oldGroom(events, p, now)),
        PREFIXES.map((k) => oldSuppressed(events, k, now)),
      ]);
    },
    neu: (s) => {
      const wakes = s.fold(tlWakesFold);
      return NOWS.map((later) => newestAt(s) + later).map((now) => [
        PROJECTS.map((p) => groomWakesInHour(wakes, p, now)),
        PREFIXES.map((k) => wakeSuppressed(wakes, k, now)),
      ]);
    },
  },
];

const OTHER_KINDS = ["tick.run", "card.done", "x.other"];

/** The fold's events with another row after about half of them, at rising times. */
export function foldCaseEvents(c: FoldCase, r: R): RawEvent[] {
  const rows: RawEvent[] = [];
  let at = T0;
  for (let i = 0; i < EVENTS; i++) {
    // About 5,000 s in all: more than the hour of the groom count.
    at += Math.floor(r() * 5_000);
    const [kind, data] = c.gen(r, i);
    rows.push([kind, data, at]);
    if (r() < 0.5) rows.push([pick(r, OTHER_KINDS), { card: pick(r, CARDS), n: i }, at]);
  }
  return rows;
}
