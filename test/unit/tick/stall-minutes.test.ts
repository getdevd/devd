/** The stall check counts 60 real minutes of the store clock and skips cards that wait by design. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { addOwnerNeed, meetOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import {
  observeIdleCards,
  observeStall,
  observeStalls,
  openBlocker,
} from "../../../src/tick/blocker.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  return { clock, store: opened.value };
}
type World = ReturnType<typeof world>;

const session = (w: World, id: string, status: "running" | "gone", verifier = false) =>
  w.store.insertSession({
    session_id: id,
    name: verifier ? "ver:A-1" : "eng:A-1",
    role: "engineer",
    ...(verifier ? { verifier: true } : {}),
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: "/w",
    status,
    started_at: START,
  });

/** One pass of both observers over the card, as the tick runs them. */
const both = (w: World, held: ReadonlySet<string> = new Set()) => {
  w.store.beginPass("p");
  observeStalls({ store: w.store }, "p", held);
  observeIdleCards({ store: w.store }, "p", ["A-1"], held);
  w.store.endPass("p");
};
const stalls = (w: World) => w.store.listBlockers().filter((b) => b.cause === "stall");

describe("the stall check counts minutes, not passes", () => {
  const pass = (w: World, mark = "Doing|0") => {
    w.store.beginPass("p");
    const b = observeStall(w.store, "p", "A-1", mark);
    w.store.endPass("p");
    return b;
  };

  test("100 passes inside 59 minutes open nothing; the pass at 60 opens one; none follows", () => {
    const w = world();
    expect(pass(w)).toBeNull();
    for (let i = 0; i < 100; i++) {
      w.clock.advance((59 * MIN) / 100);
      expect(pass(w)).toBeNull();
    }
    w.clock.advance(MIN);
    const b = pass(w);
    expect(b?.cause).toBe("stall");
    expect(b?.owner).toBe("tl:p");
    pass(w);
    w.clock.advance(MIN);
    pass(w);
    expect(w.store.listBlockers()).toHaveLength(1);
  });

  test("the first pass at 61 minutes after 2 passes opens one", () => {
    const w = world();
    pass(w);
    w.clock.advance(61 * MIN);
    expect(pass(w)).not.toBeNull();
    expect(w.store.listBlockers()).toHaveLength(1);
  });

  test("a mark that changes every 30 minutes for 5 hours opens none", () => {
    const w = world();
    for (let i = 0; i < 10; i++) {
      pass(w, `Doing|${i}`);
      w.clock.advance(30 * MIN);
    }
    expect(w.store.listBlockers()).toEqual([]);
  });

  test("a pass that did not see the card starts the minutes again", () => {
    const w = world();
    pass(w);
    w.clock.advance(59 * MIN);
    w.store.beginPass("p");
    w.store.endPass("p");
    w.clock.advance(2 * MIN);
    expect(pass(w)).toBeNull();
  });
});

describe("a card that is truly stuck", () => {
  test("a started card with no live session and no progress opens one blocker after 60 minutes", () => {
    const w = world();
    session(w, "s-1", "gone");
    both(w);
    w.clock.advance(61 * MIN);
    both(w);
    both(w);
    expect(stalls(w)).toHaveLength(1);
  });
});

describe("a live session that progressed inside the 60 minutes", () => {
  test("an Engineer that stopped 60+ minutes ago and a verifier that progressed: none opens, both paths", () => {
    const w = world();
    session(w, "s-1", "running");
    session(w, "s-2", "running", true);
    both(w);
    w.clock.advance(61 * MIN);
    w.store.restartProgress("s-2");
    both(w);
    w.clock.advance(30 * MIN);
    both(w);
    expect(stalls(w)).toEqual([]);
  });
});

describe("the 60 minutes start at the last progress of a live session", () => {
  test("an Engineer that progressed at minute 0 and then stopped opens one blocker at minute 60", () => {
    const w = world();
    session(w, "s-1", "running");
    w.store.restartProgress("s-1");
    both(w);
    w.clock.advance(59 * MIN);
    both(w);
    expect(stalls(w)).toEqual([]);
    w.clock.advance(1 * MIN);
    both(w);
    both(w);
    expect(stalls(w)).toHaveLength(1);
  });
});

describe("a card that waits by design opens none after 3 hours", () => {
  const hours3 = (w: World, held?: ReadonlySet<string>) => {
    both(w, held);
    for (let i = 0; i < 6; i++) {
      w.clock.advance(30 * MIN);
      both(w, held);
    }
    return stalls(w);
  };

  test("a held card (waits for a slot or a dependency)", () => {
    const w = world();
    session(w, "s-1", "running");
    expect(hours3(w, new Set(["A-1"]))).toEqual([]);
  });

  test("a card with an owner need, in either id form", () => {
    for (const card of ["A-1", "conn_A-1"]) {
      const w = world();
      session(w, "s-1", "gone");
      addOwnerNeed(w.store, { card, what: "key", env: null, machine: "hq", project: "p", by: "t" });
      expect(hours3(w)).toEqual([]);
    }
  });

  test("a met need no longer holds the card", () => {
    const w = world();
    session(w, "s-1", "gone");
    const id = addOwnerNeed(w.store, {
      card: "A-1",
      what: "key",
      env: null,
      machine: "hq",
      project: "p",
      by: "t",
    });
    both(w);
    w.clock.advance(2 * 60 * MIN);
    meetOwnerNeed(w.store, id, "t");
    both(w);
    w.clock.advance(61 * MIN);
    both(w);
    expect(stalls(w)).toHaveLength(1);
  });

  test("a parked card", () => {
    const w = world();
    session(w, "s-1", "gone");
    recordPark(w.store, { card: "A-1", project: "p", reason: "r", by: "tl", until: null });
    expect(hours3(w)).toEqual([]);
  });

  test("a card with another open blocker", () => {
    const w = world();
    session(w, "s-1", "gone");
    openBlocker(w.store, {
      card: "A-1",
      project: "p",
      cause: "verifier-config-gap",
      detail: "d",
      remedy: { kind: "none" },
      check: { kind: "verifier-moved" },
    });
    expect(hours3(w)).toEqual([]);
    expect(w.store.listBlockers()).toHaveLength(1);
  });

  test("a Todo card and a Backlog card", () => {
    for (const name of ["Todo", "Backlog"]) {
      const w = world();
      w.store.upsertTrackerCard({
        connection: "c",
        linear_id: LinearId.parse("A-1"),
        title: "t",
        state_id: name.toLowerCase(),
        state_name: name,
        url: "",
        refreshed_at: START,
      });
      expect(hours3(w)).toEqual([]);
    }
  });
});
