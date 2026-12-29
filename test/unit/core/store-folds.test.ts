/**
 * The mechanics of a stored fold: what a call reads, when it builds again, how it behaves in
 * a transaction, how a state is encoded, and the version check of a changed fold.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { decodeFoldState, encodeFoldState } from "../../../src/core/fold-state.parser.ts";
import { unsetKeysFold } from "../../../src/core/folds/unset-keys.ts";
import { eventReadCounts } from "../../../src/core/store.ts";
import { foldRecords } from "../../../src/core/store-folds.ts";
import {
  foldRow,
  insertRows,
  newStorePath,
  openStore,
  type RawEvent,
} from "../../helpers/fold-rows.ts";
import { foldFileOf, foldVersionProblems } from "../../helpers/fold-versions.ts";

const T0 = 1_800_000_000_000;

/** The fold rows read by the call. */
function rowsRead<T>(fn: () => T): { value: T; rows: number } {
  const before = eventReadCounts().methods.fold ?? 0;
  const value = fn();
  return { value, rows: (eventReadCounts().methods.fold ?? 0) - before };
}

/** The fold notes the call logged. */
function notesOf(fn: () => void) {
  const before = foldRecords().notes.length;
  fn();
  return foldRecords().notes.slice(before);
}

const report = (connection: string): RawEvent => ["tick.error", { connection }, T0];
const clear = (connection: string): RawEvent => ["tick.key-clear", { connection }, T0];

type Cell = string | number | null;

function setRow(path: string, version: Cell, last: Cell, state: Cell): void {
  const db = new Database(path);
  db.query(
    `INSERT INTO event_folds (name, version, last_id, state) VALUES (?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET version = excluded.version, last_id = excluded.last_id,
       state = excluded.state`,
  ).run(unsetKeysFold.name, version, last, state);
  db.close();
}

const maxId = (path: string): number => {
  const db = new Database(path, { readonly: true });
  const row = db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM events").get();
  db.close();
  return row?.id ?? 0;
};

describe("reads", () => {
  test("a second call reads 0 rows, one new event 1 row, another kind moves only the cursor", () => {
    const path = newStorePath();
    insertRows(path, [report("a"), ["tick.run", {}, T0], report("b")]);
    const store = openStore(path);
    expect(rowsRead(() => store.fold(unsetKeysFold))).toEqual({
      value: new Set(["a", "b"]),
      rows: 2,
    });
    expect(rowsRead(() => store.fold(unsetKeysFold)).rows).toBe(0);
    store.appendEvent("tick.key-clear", { connection: "a" });
    expect(rowsRead(() => store.fold(unsetKeysFold))).toEqual({ value: new Set(["b"]), rows: 1 });
    const before = foldRow(path, unsetKeysFold.name);
    store.appendEvent("tick.run", { project: "p" });
    expect(rowsRead(() => store.fold(unsetKeysFold))).toEqual({ value: new Set(["b"]), rows: 0 });
    const after = foldRow(path, unsetKeysFold.name);
    expect(after?.state).toBe(before?.state);
    expect(after?.last_id).toBe(maxId(path));
    expect(after?.last_id).toBeGreaterThan(Number(before?.last_id));
    store.close();
  });
});

describe("rebuilds", () => {
  const built = (path: string) => {
    const store = openStore(path);
    const out = rowsRead(() => store.fold(unsetKeysFold));
    store.close();
    return out;
  };

  test("a lower version is built again from the first event, with no fold_invalid", () => {
    const path = newStorePath();
    insertRows(path, [report("a"), report("b"), clear("a")]);
    setRow(path, unsetKeysFold.version, 3, encodeFoldState(new Set(["z"])));
    const next = { ...unsetKeysFold, version: unsetKeysFold.version + 1 };
    const store = openStore(path);
    const notes = notesOf(() => {
      expect(rowsRead(() => store.fold(next))).toEqual({ value: new Set(["b"]), rows: 3 });
    });
    store.close();
    expect(notes).toEqual([]);
    expect(foldRow(path, unsetKeysFold.name)).toEqual({
      version: next.version,
      last_id: 3,
      state: encodeFoldState(new Set(["b"])),
    });
  });

  const INVALID: readonly [string, Cell, Cell, Cell][] = [
    ["a version that is not a positive whole number", "two", 3, encodeFoldState(new Set())],
    ["a version of 0", 0, 3, encodeFoldState(new Set())],
    ["a negative last_id", 1, -1, encodeFoldState(new Set())],
    ["a last_id that is not whole", 1, 1.5, encodeFoldState(new Set())],
    ["a last_id above the newest event", 1, 99, encodeFoldState(new Set())],
    ["a state that is not text", 1, 3, null],
    ["a state that is not JSON", 1, 3, "{"],
    ["a state of the wrong shape", 1, 3, encodeFoldState(new Map([["a", 1]]))],
    ["a state with an unknown tag", 1, 3, '["q"]'],
  ];
  for (const [what, version, last, state] of INVALID) {
    test(`${what} is built again and logs fold_invalid`, () => {
      const path = newStorePath();
      insertRows(path, [report("a"), report("b"), clear("a")]);
      setRow(path, version, last, state);
      const notes = notesOf(() => {
        expect(built(path)).toEqual({ value: new Set(["b"]), rows: 3 });
      });
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ kind: "fold_invalid", name: unsetKeysFold.name });
      expect(foldRow(path, unsetKeysFold.name)).toEqual({
        version: unsetKeysFold.version,
        last_id: 3,
        state: encodeFoldState(new Set(["b"])),
      });
    });
  }

  test("a row of a newer version is folded in memory and left as it is", () => {
    const path = newStorePath();
    insertRows(path, [report("a"), report("b"), clear("a")]);
    setRow(path, unsetKeysFold.version + 1, 2, "newer state");
    expect(built(path)).toEqual({ value: new Set(["b"]), rows: 3 });
    expect(foldRow(path, unsetKeysFold.name)).toEqual({
      version: unsetKeysFold.version + 1,
      last_id: 2,
      state: "newer state",
    });
  });
});

describe("transactions", () => {
  test("inside an immediate transaction the fold writes with it, or not at all", () => {
    const path = newStorePath();
    insertRows(path, [report("a")]);
    const store = openStore(path);
    store.atomicallyNow(() => {
      store.appendEvent("tick.error", { connection: "b" });
      expect(store.fold(unsetKeysFold)).toEqual(new Set(["a", "b"]));
    });
    expect(foldRow(path, unsetKeysFold.name)).toMatchObject({ last_id: 2 });
    expect(() =>
      store.atomicallyNow(() => {
        store.appendEvent("tick.error", { connection: "c" });
        expect(store.fold(unsetKeysFold)).toEqual(new Set(["a", "b", "c"]));
        throw new Error("roll back");
      }),
    ).toThrow("roll back");
    expect(foldRow(path, unsetKeysFold.name)).toEqual({
      version: unsetKeysFold.version,
      last_id: 2,
      state: encodeFoldState(new Set(["a", "b"])),
    });
    store.close();
  });

  test("inside atomically the fold runs, as atomically takes the write lock first", () => {
    const store = openStore(newStorePath());
    expect(store.atomically(() => store.fold(unsetKeysFold))).toEqual(new Set());
    // A transaction inside an immediate one is still immediate.
    expect(store.atomicallyNow(() => store.atomically(() => store.fold(unsetKeysFold)))).toEqual(
      new Set(),
    );
    store.close();
  });
});

describe("encoding", () => {
  const roundTrip = (v: unknown) => decodeFoldState(encodeFoldState(v));

  test("maps, sets, key types, order, undefined, -0 and non-finite numbers come back", () => {
    const value = new Map<unknown, unknown>([
      ["1", "string key"],
      [1, "number key"],
      ["b", new Set([3, "3", undefined])],
      [
        "a",
        {
          z: -0,
          y: Number("1e400"),
          x: -Number("1e400"),
          w: Number.NaN,
          v: undefined,
          u: [null, true],
        },
      ],
    ]);
    const back = roundTrip(value);
    expect(back).toBeInstanceOf(Map);
    if (!(back instanceof Map)) return;
    expect([...back.keys()]).toEqual(["1", 1, "b", "a"]);
    expect(back.get("1")).toBe("string key");
    expect(back.get(1)).toBe("number key");
    expect([...back.get("b")]).toEqual([3, "3", undefined]);
    const obj = back.get("a");
    expect(Object.keys(obj)).toEqual(["z", "y", "x", "w", "v", "u"]);
    expect(Object.is(obj.z, -0)).toBe(true);
    expect(obj.y).toBe(Number.POSITIVE_INFINITY);
    expect(obj.x).toBe(Number.NEGATIVE_INFINITY);
    expect(Number.isNaN(obj.w)).toBe(true);
    expect("v" in obj && obj.v === undefined).toBe(true);
    expect(obj.u).toEqual([null, true]);
  });

  test("event data shaped like a tag stays data", () => {
    const data = ["u", ["n", "-0"], ["m", "a", 1], { __proto__: "x", "": ["s"] }];
    const back = roundTrip(new Set([data, "u", "n"]));
    expect(back).toEqual(new Set([data, "u", "n"]));
    const obj = JSON.parse('{"__proto__": ["o"]}');
    const again = roundTrip(obj);
    expect(typeof again === "object" && again !== null && Object.hasOwn(again, "__proto__")).toBe(
      true,
    );
    expect(Object.getPrototypeOf(again)).toBe(Object.prototype);
  });

  test("text the encoder cannot have written does not decode", () => {
    for (const bad of ['{"a":1}', '["n","toString"]', '["m","a"]', '["x"]', "[]"])
      expect(() => decodeFoldState(bad)).toThrow();
  });
});

describe("version check", () => {
  const file = (version: number, body: string) =>
    `export const f = {\n  name: "f",\n  version: ${version},\n  kinds: ["k"],\n  ${body}\n};\n`;

  test("a changed fold with the same version fails; a raised version or no change passes", () => {
    const released = [foldFileOf(file(1, "step() {}"))].filter((f) => f !== null);
    const same = foldFileOf(file(1, "step() {}"));
    const changed = foldFileOf(file(1, "step(s) { s.x = 1; }"));
    const raised = foldFileOf(file(2, "step(s) { s.x = 1; }"));
    if (same === null || changed === null || raised === null) throw new Error("no fold");
    expect(foldVersionProblems(released, [same])).toEqual([]);
    expect(foldVersionProblems(released, [changed])).toEqual([
      "f: the definition changed but version stays 1",
    ]);
    expect(foldVersionProblems(released, [raised])).toEqual([]);
    expect(foldVersionProblems([], [changed])).toEqual([]);
    expect(foldFileOf("export const ALL = [];")).toBeNull();
  });
});
