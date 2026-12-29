import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { countedVerify } from "../../../src/cli/verify.ts";
import { safeUnitCard } from "../../../src/cli/verify-detach.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STALE = 15 * 60_000;
const MIN = 60_000;
const C = CardId.parse("C-1");
const D = CardId.parse("D-1");
const E = CardId.parse("E-1");

function open(clock = new FakeClock(100 * MIN)) {
  const home = tempDir("verify-one-");
  const s = Store.open(join(home, "devd.db"), clock);
  if (!s.ok) throw new Error(s.error.kind);
  return { store: s.value, clock };
}

function depsOf(clock: FakeClock) {
  let err = "";
  let out = "";
  const deps = Object.assign(Object.create(null), {
    clock,
    env: {},
    cwd: "/",
    out: (t: string) => (out += t),
    err: (t: string) => (err += t),
  });
  return { deps, err: () => err, out: () => out };
}

const passed = async () => ({ result: null, error: null });

describe("one verify of a card at a time", () => {
  test("a live admitted row refuses the card and runs nothing", async () => {
    const { store, clock } = open();
    store.admitVerify(C, 4242);
    const before = store.eventsOfKind("verify.admitted").length;
    let called = 0;
    const d = depsOf(clock);
    const code = await countedVerify(
      store,
      C,
      async () => {
        called++;
        return passed();
      },
      d.deps,
      undefined,
      undefined,
      () => true,
    );
    expect(code).toBe(1);
    expect(d.err()).toContain("already-running (pid 4242)");
    expect(called).toBe(0);
    expect(store.eventsOfKind("verify.admitted").length).toBe(before);
    expect(store.eventsOfKind("verify.attempt").length).toBe(0);
  });

  test("a dead row is released and the next run goes", async () => {
    const { store, clock } = open();
    store.admitVerify(C, 4242);
    let called = 0;
    const d = depsOf(clock);
    await countedVerify(
      store,
      C,
      async () => {
        called++;
        return passed();
      },
      d.deps,
      undefined,
      undefined,
      () => false,
    );
    expect(called).toBe(1);
    expect(
      store.eventsOfKind("verify.released").some((e) => JSON.stringify(e).includes("process gone")),
    ).toBe(true);
  });

  test("other cards run; a null-pid row blocks until it is stale", async () => {
    const { store, clock } = open();
    store.admitVerify(C, 4242);
    const run = async () => passed();
    let called = 0;
    const d = depsOf(clock);
    await countedVerify(
      store,
      D,
      async () => {
        called++;
        return passed();
      },
      d.deps,
      undefined,
      undefined,
      () => true,
    );
    expect(called).toBe(1);
    // A null pid is stored through the raw event.
    store.appendEvent("verify.admitted", { card: E, pid: null });
    const e1 = depsOf(clock);
    const code = await countedVerify(store, E, run, e1.deps, undefined, undefined, () => true);
    expect(code).toBe(1);
    expect(e1.err()).toContain("already-running");
    clock.advance(STALE + MIN);
    const e2 = depsOf(clock);
    called = 0;
    await countedVerify(
      store,
      E,
      async () => {
        called++;
        return passed();
      },
      e2.deps,
      undefined,
      undefined,
      () => true,
    );
    expect(called).toBe(1);
  });
});

describe("the unit name", () => {
  test("a card id is made safe", () => {
    expect(safeUnitCard("A/B 1")).toBe("A_B_1");
  });
});
