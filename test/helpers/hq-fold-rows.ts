import type { RawEvent } from "./fold-rows.ts";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const hex = (n: number) => n.toString(16).padStart(64, "0");
const card = (n: number) => `MOX-${n % 2_500}`;

/** One row of each kind the stored folds read, by kind, shaped as on HQ. */
const MAKERS: Record<string, (i: number) => Record<string, unknown>> = {
  "tick.error": (i) => ({
    project: `p${i % 5}`,
    card: card(i),
    error: "e",
    connection: `c${i % 3}`,
  }),
  "tick.key-clear": (i) => ({ connection: `c${i % 3}` }),
  "tick.orphan-seen": (i) => ({ machine: `w${i % 6}`, session: uuid(i), reason: "no-row" }),
  "tick.orphan-clear": (i) => ({ machine: `w${i % 6}`, session: uuid(i) }),
  "tick.orphan-check": (i) => ({ machine: `w${i % 6}` }),
  "card.move-pending": (i) => ({ card: card(i), connection: "linear", state: "in_review" }),
  // As on HQ, the moves of each card are applied: the last `card.moved` covers them.
  "card.moved": (i) => ({ card: card(i), connection: "linear", state: "todo", through: 2 ** 31 }),
  "card.done": (i) => ({ card: card(i) }),
  "card.landed": (i) => ({ card: card(i), connection: "linear", commit: hex(i) }),
  "card.closeout": (i) => ({ card: card(i), connection: "linear" }),
  "card.closeout-failed": (i) => ({ card: card(i), connection: "linear", error: "e" }),
  "card.finished": (i) => ({ card: card(i), connection: "linear" }),
  "ask.escalated": (i) => ({ message: i, level: "em", ask: i + 100_000 }),
  "owner.push": (i) => ({ message: 200_000 + i, telegram: 9_000_000 + i }),
  "owner.push-class": (i) => ({ message: 200_000 + i, class: "BLOCKED" }),
  "session.exit": (i) => ({ session: uuid(i), name: `eng:${card(i)}`, reason: "done" }),
  "session.resume": (i) => ({ session: uuid(i) }),
  "ask.sent": (i) => ({ ask: 300_000 + i, session: uuid(i) }),
  "session.gone-checked": (i) => ({ session: uuid(i) }),
  "card.text-rev": (i) => ({ card: card(i), hash: hex(i), rev: 1 + (i % 4) }),
  "card.text-read": (i) => ({ card: card(i), rev: 1 + (i % 4) }),
  "tick.act": (i) =>
    i % 2 === 0
      ? { key: `spawn:${card(i)}`, card: card(i), session: null, action: "spawn" }
      : {
          key: `tlwake:p${i % 5}:${card(i)}:w${i % 6}`,
          attempt: uuid(500_000 + i),
          groom: i % 50 === 1,
          card: card(i),
        },
  "tlwake.failed": (i) => ({ key: `tlwake:p${i % 5}:${card(i)}:w${i % 6}`, attempt: uuid(i) }),
};

/** HQ's row counts by kind of the kinds the stored folds read. */
export const HQ_FOLD_COUNTS: Record<string, number> = {
  "tick.error": 10_000,
  "tick.key-clear": 951,
  "tick.orphan-seen": 300,
  "tick.orphan-clear": 280,
  "tick.orphan-check": 2_000,
  "card.move-pending": 500,
  "card.done": 2_000,
  "card.moved": 500,
  "card.landed": 2_000,
  "card.closeout": 1_500,
  "card.closeout-failed": 100,
  "card.finished": 1_500,
  "ask.escalated": 4_627,
  "owner.push": 3_000,
  "owner.push-class": 1_500,
  "session.exit": 3_656,
  "session.resume": 1_500,
  "ask.sent": 2_500,
  "session.gone-checked": 1_000,
  "card.text-rev": 800,
  "card.text-read": 2_000,
  // Half of the acts are wakes.
  "tick.act": 8_000,
  "tlwake.failed": 300,
};

/** `count` rows of `kind` shaped as on HQ, numbered from `from`, one ms apart. */
export function hqFoldRows(kind: string, count: number, from: number, t0: number): RawEvent[] {
  const make = MAKERS[kind];
  if (make === undefined) throw new Error(`no maker for ${kind}`);
  return Array.from({ length: count }, (_, i): RawEvent => [kind, make(from + i), t0 + from + i]);
}
