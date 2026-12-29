import {
  arrayOf,
  type Check,
  decodeWith,
  either,
  type FoldDef,
  isNumber,
  isUndefined,
  mapOf,
  record,
  setOf,
} from "../fold-state.parser.ts";

/** The message of an `owner.push` row with a numeric `message`, and its Telegram id. */
type PushedMessage = readonly [message: number, telegram: number | undefined];

/** The original push of a message: its time and Telegram id. */
export type OriginalPush = { readonly at: number; readonly telegram: number | undefined };

/** What the reads of `owner.push` need, from every row of the kind. */
export type OwnerPushesState = {
  /** Each row with a numeric `message`, oldest first. */
  readonly pushed: PushedMessage[];
  /** The numeric `target` of each row. */
  readonly claimed: Set<number>;
  /** The first row of each numeric `message` that has no numeric `reminder`. */
  readonly first: Map<number, OriginalPush>;
  /** The greatest time of the rows of each numeric `reminder`. */
  readonly lastReminder: Map<number, number>;
  /** By numeric Telegram id, the ask (`reminder`, else `message`) of the last row that names a numeric one. */
  readonly askOfTelegram: Map<number, number>;
  /** By ask (`reminder`, else `message`), the numeric Telegram id of its last row that has one. */
  readonly telegramOfAsk: Map<number, number>;
};

const telegramOf = (v: unknown) => (typeof v === "number" ? v : undefined);
const isTelegram = either(isNumber, isUndefined);
const isPushed: Check<PushedMessage> = (v): v is PushedMessage =>
  Array.isArray(v) && v.length === 2 && isNumber(v[0]) && isTelegram(v[1]);
const isOriginal = record<OriginalPush>({ at: isNumber, telegram: isTelegram });
const isState = record<OwnerPushesState>({
  pushed: arrayOf(isPushed),
  claimed: setOf(isNumber),
  first: mapOf(isNumber, isOriginal),
  lastReminder: mapOf(isNumber, isNumber),
  askOfTelegram: mapOf(isNumber, isNumber),
  telegramOfAsk: mapOf(isNumber, isNumber),
});

export const ownerPushesFold: FoldDef<OwnerPushesState> = {
  name: "owner-pushes",
  version: 1,
  kinds: ["owner.push"],
  init: () => ({
    pushed: [],
    claimed: new Set(),
    first: new Map(),
    lastReminder: new Map(),
    askOfTelegram: new Map(),
    telegramOfAsk: new Map(),
  }),
  step(s, e) {
    const { message, reminder, target, telegram } = e.data;
    const tg = telegramOf(telegram);
    if (typeof message === "number") s.pushed.push([message, tg]);
    if (typeof target === "number") s.claimed.add(target);
    if (typeof reminder === "number")
      s.lastReminder.set(reminder, Math.max(s.lastReminder.get(reminder) ?? 0, e.at));
    else if (typeof message === "number" && !s.first.has(message))
      s.first.set(message, { at: e.at, telegram: tg });
    const ask = typeof reminder === "number" ? reminder : message;
    if (typeof ask === "number" && tg !== undefined) {
      s.askOfTelegram.set(tg, ask);
      s.telegramOfAsk.set(ask, tg);
    }
  },
  encode: (s) => s,
  decode: decodeWith("owner-pushes", isState),
};
