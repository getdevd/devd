import type { ParsedEventRow } from "./event-row.parser.ts";

/**
 * A stored fold: a state built from the events of `kinds` in id order, kept in the
 * `event_folds` table with the last event id it covers. `step` changes the state in place.
 * `encode` gives a value `encodeFoldState` can write; `decode` takes the value back and
 * throws when it is not a state of this fold. A changed definition needs a higher `version`.
 */
export type FoldDef<S> = {
  readonly name: string;
  readonly version: number;
  readonly kinds: readonly string[];
  init(): S;
  step(state: S, row: ParsedEventRow): void;
  encode(state: S): unknown;
  decode(value: unknown): S;
};

/**
 * The stored text of a state. Every array is written with a tag as its first element, so a
 * string, however it reads, is never taken as a tag:
 * `["a", ...items]` an array, `["o", key, value, ...]` a plain object, `["m", key, value, ...]`
 * a Map, `["s", ...items]` a Set, `["u"]` undefined, `["n", text]` -0, NaN or an infinity.
 * Strings, finite numbers, booleans and null are written as they are.
 */
export function encodeFoldState(value: unknown): string {
  return JSON.stringify(tagged(value));
}

function tagged(v: unknown): unknown {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (v === undefined) return ["u"];
  if (typeof v === "number")
    return Number.isFinite(v) && !Object.is(v, -0) ? v : ["n", Object.is(v, -0) ? "-0" : String(v)];
  if (Array.isArray(v)) return ["a", ...v.map(tagged)];
  if (v instanceof Map) return ["m", ...[...v].flatMap(([k, x]) => [tagged(k), tagged(x)])];
  if (v instanceof Set) return ["s", ...[...v].map(tagged)];
  if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype)
    return ["o", ...Object.entries(v).flatMap(([k, x]) => [k, tagged(x)])];
  throw new Error(`a fold state cannot hold ${typeof v}`);
}

const SPECIAL: Record<string, number> = {
  "-0": -0,
  NaN: Number.NaN,
  Infinity: Number.POSITIVE_INFINITY,
  "-Infinity": Number.NEGATIVE_INFINITY,
};

/** The value `encodeFoldState` wrote. Throws on text it cannot have written. */
export function decodeFoldState(text: string): unknown {
  return untagged(JSON.parse(text));
}

function untagged(v: unknown): unknown {
  if (v === null || typeof v === "string" || typeof v === "boolean" || typeof v === "number")
    return v;
  if (!Array.isArray(v)) throw new Error("not a tagged fold value");
  const [tag, ...rest] = v;
  switch (tag) {
    case "u":
      if (rest.length === 0) return undefined;
      break;
    case "n":
      return special(rest);
    case "a":
      return rest.map(untagged);
    case "s":
      return new Set(rest.map(untagged));
    case "m":
      return new Map(pairs(rest).map(([k, x]) => [untagged(k), untagged(x)]));
    case "o":
      return plainObject(rest);
  }
  throw new Error(`not a fold tag: ${JSON.stringify(tag)}`);
}

function special(rest: unknown[]): number {
  const [text] = rest;
  if (rest.length !== 1 || typeof text !== "string" || !Object.hasOwn(SPECIAL, text))
    throw new Error("not a fold number");
  return SPECIAL[text] ?? Number.NaN;
}

function plainObject(rest: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, x] of pairs(rest)) {
    if (typeof k !== "string") throw new Error("a fold object key is not a string");
    // Defined, not assigned, so a `__proto__` key stays an own field.
    Object.defineProperty(out, k, { value: untagged(x), enumerable: true, writable: true });
  }
  return out;
}

function pairs(items: unknown[]): [unknown, unknown][] {
  if (items.length % 2 !== 0) throw new Error("a fold map has a key with no value");
  const out: [unknown, unknown][] = [];
  for (let i = 0; i < items.length; i += 2) out.push([items[i], items[i + 1]]);
  return out;
}

/** A check that a decoded value has the type `T`. */
export type Check<T> = (v: unknown) => v is T;

export const isString: Check<string> = (v): v is string => typeof v === "string";
export const isNumber: Check<number> = (v): v is number => typeof v === "number";
export const isBoolean: Check<boolean> = (v): v is boolean => typeof v === "boolean";

/** A check for a Map whose keys and values pass the checks. */
export const mapOf =
  <K, V>(key: Check<K>, value: Check<V>): Check<Map<K, V>> =>
  (v): v is Map<K, V> => {
    if (!(v instanceof Map)) return false;
    for (const [k, x] of v) if (!key(k) || !value(x)) return false;
    return true;
  };

/** A check for a Set whose items pass the check. */
export const setOf =
  <T>(item: Check<T>): Check<Set<T>> =>
  (v): v is Set<T> =>
    v instanceof Set && [...v].every(item);

/** A check for an array whose items pass the check. */
export const arrayOf =
  <T>(item: Check<T>): Check<T[]> =>
  (v): v is T[] =>
    Array.isArray(v) && v.every(item);

/** A `decode` for a state that `check` accepts as it was decoded; it throws for any other. */
export const decodeWith =
  <S>(name: string, check: Check<S>) =>
  (v: unknown): S => {
    if (!check(v)) throw new Error(`not a ${name} state`);
    return v;
  };

/** A check for a plain object with exactly these fields, each passing its check. */
export function record<T extends Record<string, unknown>>(
  fields: {
    [K in keyof T]: Check<T[K]>;
  },
): Check<T> {
  const names = Object.keys(fields);
  return (v): v is T => {
    if (typeof v !== "object" || v === null || v instanceof Map || v instanceof Set) return false;
    if (Array.isArray(v)) return false;
    const keys = Object.keys(v);
    if (keys.length !== names.length) return false;
    return names.every(
      (n) => n in v && (fields[n] as Check<unknown>)((v as Record<string, unknown>)[n]),
    );
  };
}

/** A check that passes a value of either check. */
export const either =
  <A, B>(a: Check<A>, b: Check<B>): Check<A | B> =>
  (v): v is A | B =>
    a(v) || b(v);

export const isUndefined: Check<undefined> = (v): v is undefined => v === undefined;
export const isAny: Check<unknown> = (_v): _v is unknown => true;
