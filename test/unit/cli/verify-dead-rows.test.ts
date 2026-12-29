import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { writeMarker } from "../../../src/verify/marker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = CardId.parse("A-1");
const B = CardId.parse("B-2");
const LINE = "verify: A-1: released a running row whose process is gone\n";
const DEAD = 111;
const LIVE = 222;
const alive = (pid: number) => pid === LIVE;

function open(path: string): Store {
  const s = Store.open(path, new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

function setup() {
  const dir = tempDir("verify-dead-rows-");
  const path = join(dir, "devd.db");
  return { dir, path, store: open(path) };
}

function fail(store: Store, card: CardId) {
  const { admitted } = store.admitVerify(card, LIVE);
  if (admitted === null) throw new Error("refused");
  store.settleVerify(card, admitted, true);
}

async function load() {
  const mod = await import("../../../src/cli/verify.ts");
  const fn = Object.entries(mod).find(([k]) => k === "releaseDeadRows")?.[1];
  expect(typeof fn).toBe("function");
  return mod.releaseDeadRows;
}

async function run(store: Store, card: CardId) {
  let out = "";
  const releaseDeadRows = await load();
  const n = releaseDeadRows(store, card, { out: (t) => (out += t) }, alive);
  return { n, out };
}

describe("admitVerify", () => {
  test("stores the calling process pid", () => {
    const { store } = setup();
    store.admitVerify(A);
    const rows = store.eventsOfKind("verify.admitted");
    expect(rows.length).toBe(1);
    expect(JSON.stringify(rows[0])).toContain(`"pid":${process.pid}`);
  });
});

describe("releaseDeadRows", () => {
  test("releases a dead row and keeps the failures", async () => {
    const { store } = setup();
    fail(store, A);
    store.admitVerify(A, DEAD);
    expect(store.verifyBudget(A, 3)).toMatchObject({ failures: 1, running: 1 });
    expect(await run(store, A)).toEqual({ n: 1, out: LINE });
    expect(store.verifyBudget(A, 3)).toMatchObject({ failures: 1, running: 0 });
  });

  test("keeps a row with a live pid", async () => {
    const { store } = setup();
    store.admitVerify(A, LIVE);
    const before = store.eventsOfKind("verify.released").length;
    expect(await run(store, A)).toEqual({ n: 0, out: "" });
    expect(store.eventsOfKind("verify.released").length).toBe(before);
    expect(store.verifyBudget(A, 3).running).toBe(1);
  });

  test("keeps a row with no pid", async () => {
    const { store } = setup();
    store.appendEvent("verify.admitted", { card: A });
    expect(await run(store, A)).toEqual({ n: 0, out: "" });
    expect(store.verifyBudget(A, 3).running).toBe(1);
  });

  test("overlap: a marker naming the dead pid does not release the live row", async () => {
    const { store, dir } = setup();
    store.admitVerify(A, LIVE, undefined, () => false);
    store.admitVerify(A, DEAD, undefined, () => false);
    writeMarker(dir, A, DEAD, 1_000);
    expect(await run(store, A)).toEqual({ n: 1, out: LINE });
    expect(store.verifyBudget(A, 3).running).toBe(1);
    expect(store.openVerifies(A).map((r) => r.pid)).toEqual([LIVE]);
  });

  test("releases two dead rows and leaves another card alone", async () => {
    const { store } = setup();
    store.admitVerify(A, DEAD, undefined, alive);
    store.admitVerify(A, DEAD, undefined, alive);
    store.admitVerify(B, DEAD, undefined, alive);
    expect(await run(store, A)).toEqual({ n: 2, out: LINE + LINE });
    expect(store.verifyBudget(B).running).toBe(1);
  });

  test("adds no failure; three stored failures stay blocked", async () => {
    const { store } = setup();
    fail(store, A);
    fail(store, A);
    store.admitVerify(A, DEAD);
    await run(store, A);
    expect(store.verifyBudget(A, 3)).toMatchObject({ failures: 2, running: 0 });
    expect(store.eventsOfKind("verify.failed").length).toBe(2);
    fail(store, A);
    expect((await run(store, A)).n).toBe(0);
    expect(store.verifyBudget(A, 3)).toMatchObject({ failures: 3, blocked: true });
  });

  test("a call that read the row before another released it appends nothing", async () => {
    const { store, path } = setup();
    store.admitVerify(A, DEAD);
    const other = open(path);
    let out = "";
    const o = { out: (t: string) => (out += t) };
    const releaseDeadRows = await load();
    let inner = 0;
    // The outer call has read the open row when the pid check runs; the inner call then
    // releases the row first, so the outer call must find it settled.
    const outerAlive = (pid: number) => {
      if (inner === 0) inner = releaseDeadRows(other, A, o, alive);
      return alive(pid);
    };
    const outer = releaseDeadRows(store, A, o, outerAlive);
    expect([inner, outer]).toEqual([1, 0]);
    expect(out).toBe(LINE);
    const released = store.eventsOfKind("verify.released");
    expect(released.length).toBe(1);
    expect(JSON.stringify(released[0])).toContain("process gone");
  });
});
