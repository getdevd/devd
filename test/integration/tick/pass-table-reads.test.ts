/**
 * A tick pass reads the need blockers, the sessions and the ended cards from the database at most
 * once per change, however many cards it looks at.
 * Command: bun test test/integration/tick/pass-table-reads.test.ts
 */

import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { addOwnerNeed, cardOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store, storeQueryCounts } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { openPassStoreWorld } from "./pass-store-reads.test.ts";

const NOW = 1_800_000_000_000;
type Method = "needBlockerStates" | "listSessions" | "endedCards";
const METHODS: readonly Method[] = ["needBlockerStates", "listSessions", "endedCards"];

/** The reads of a pass, by method: a whole-table read, and a read that a transaction guards. */
type Reads = { whole: number; guarded: number };

const count = (key: string): number => storeQueryCounts().get(key) ?? 0;
const snapshot = (): Record<string, number> =>
  Object.fromEntries(
    METHODS.flatMap((m) => [m, `${m}:whole`, `${m}:guarded`].map((k) => [k, count(k)])),
  );

const need = (card: string) => ({
  card,
  what: "a key",
  env: null,
  machine: "hq",
  project: "p",
  by: "eng",
});

async function passWithNeeds(landed: number) {
  const world = await openPassStoreWorld(landed);
  try {
    addOwnerNeed(world.store, need("R-100"));
    addOwnerNeed(world.store, need("R-101"));
    const before = snapshot();
    const { result } = await world.pass();
    expect(result.kind).toBe("ran");
    const after = snapshot();
    const diff = (k: string): number => (after[k] ?? 0) - (before[k] ?? 0);
    const reads = new Map(
      METHODS.map((m): [Method, Reads & { all: number }] => [
        m,
        { whole: diff(`${m}:whole`), guarded: diff(`${m}:guarded`), all: diff(m) },
      ]),
    );
    const found = ["R-100", "R-101", "R-102"].map((c) => cardOwnerNeeds(world.store, c).length);
    return { reads, found };
  } finally {
    world.close();
  }
}

test("a pass reads each of the three tables at most 4 times, whatever the cards", async () => {
  const small = await passWithNeeds(20);
  const large = await passWithNeeds(200);
  for (const r of [small, large]) {
    for (const m of METHODS) {
      const got = r.reads.get(m);
      // Reads of other handles in the pass are in `all` too; the pass's own are never more.
      expect(got?.all).toBeGreaterThanOrEqual((got?.whole ?? 0) + (got?.guarded ?? 0));
      expect(got?.whole).toBeLessThanOrEqual(4);
    }
    // The pass asks for the blockers and the sessions, so each has at least one read.
    expect(r.reads.get("needBlockerStates")?.whole).toBeGreaterThan(0);
    expect(r.reads.get("listSessions")?.whole).toBeGreaterThan(0);
    // The two cards with an open need still show it; a card with none shows none.
    expect(r.found).toEqual([1, 1, 0]);
  }
  // The number of reads, guarded ones too, is the same with 20 and with 200 cards.
  expect(large.reads).toEqual(small.reads);
}, 120_000);

test("a read in a pass shows each change once, and a read in a transaction is live", () => {
  const dir = tempDir("devd-table-reads-");
  const path = join(dir, "devd.db");
  const open = (): Store => {
    const opened = Store.open(path, new FakeClock(NOW));
    if (!opened.ok) throw new Error(JSON.stringify(opened.error));
    return opened.value;
  };
  const store = open();
  const other = open();
  let n = 0;
  const writes: Record<Method, (s: Store) => void> = {
    needBlockerStates: (s) => addOwnerNeed(s, need(`R-${++n}`)),
    listSessions: (s) =>
      s.insertSession({
        session_id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
        name: `eng:R-${n}`,
        role: "engineer",
        card_id: `R-${n}`,
        project: "p",
        machine: "hq",
        runtime: "claude",
        handle: `h-${n}`,
        cwd: dir,
        status: "running",
        started_at: NOW + n,
      }),
    endedCards: (s) => s.appendEvent("card.done", { card: `R-${++n}` }),
  };
  const call = (s: Store, m: Method): unknown[] => s[m]();
  try {
    store.beginPassReads();
    for (const m of METHODS) {
      const whole = (): number => count(`${m}:whole`);
      const five = (s: Store): void => {
        for (let i = 0; i < 5; i++) call(s, m);
      };
      let base = whole();
      five(store);
      expect(whole() - base).toBe(1);
      expect(call(store, m).length).toBe(0);

      // A change that the pass itself writes.
      base = whole();
      writes[m](store);
      five(store);
      expect(whole() - base).toBe(1);
      expect(call(store, m).length).toBe(1);

      // A change that a second handle commits.
      base = whole();
      writes[m](other);
      five(store);
      expect(whole() - base).toBe(1);
      expect(call(store, m).length).toBe(2);

      // A caller that changes the list does not change the next answer.
      const list = call(store, m);
      list.sort().reverse();
      list.length = 0;
      expect(call(store, m).length).toBe(2);

      // A read in a transaction goes to the database each time and is counted apart.
      base = whole();
      const guarded = count(`${m}:guarded`);
      store.atomicallyNow(() => {
        call(store, m);
        call(store, m);
      });
      expect(whole() - base).toBe(0);
      expect(count(`${m}:guarded`) - guarded).toBe(2);
    }
  } finally {
    store.endPassReads();
    store.close();
    other.close();
  }
});
