/** A closed blocker does not return with the same card, cause and detail while the card is the same. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const text = (description: string) =>
    store.saveCardText({
      card_id: "A-1",
      connection: "c",
      title: "t",
      description,
      saved_at: clock.now(),
    });
  const session = (id: string) =>
    store.insertSession({
      session_id: id,
      name: `eng:${id}`,
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
  const open = (detail = "move failed for A-1 on 3 passes in a row: x", cause = "card-error.row") =>
    openBlocker(store, {
      card: "A-1",
      project: "p",
      cause,
      detail,
      remedy: { kind: "none" },
      check: { kind: "holder-answer" },
    });
  const suppressed = () => store.eventsOfKind("blocker-suppressed");
  // One blocker opened and closed, with the card text and a session older than the close.
  const closedOne = () => {
    text("one");
    session("s1");
    clock.advance(MIN);
    const first = open().blocker;
    clock.advance(MIN);
    store.closeBlocker(first.id, "gone", "self");
    clock.advance(MIN);
    return first;
  };
  return { clock, store, text, session, open, suppressed, closedOne };
}

describe("a closed blocker does not return while nothing changed", () => {
  test("the same card, cause and detail opens nothing and stores an event", () => {
    const w = world();
    const first = w.closedOne();
    const again = w.open("move failed for A-1 on 5 passes in a row: x");
    expect(again.fresh).toBe(false);
    expect(w.store.listBlockers()).toEqual([]);
    expect(w.suppressed().map((e) => e.data.blocker)).toEqual([first.id]);
  });

  test("an error text that holds a streak phrase is a different detail", () => {
    const w = world();
    w.closedOne();
    expect(
      w.open("move failed for A-1 on 4 passes in a row: x on 3 passes in a row: y").fresh,
    ).toBe(true);
  });

  test("a new session in the millisecond of the close opens the blocker", () => {
    const w = world();
    w.text("one");
    w.session("s1");
    const first = w.open().blocker;
    w.store.closeBlocker(first.id, "gone", "self");
    w.session("s2");
    expect(w.open().fresh).toBe(true);
  });

  test("an unchanged card in the millisecond of the close opens nothing", () => {
    const w = world();
    w.text("one");
    w.session("s1");
    const first = w.open().blocker;
    w.store.closeBlocker(first.id, "gone", "self");
    expect(w.open().fresh).toBe(false);
    expect(w.store.listBlockers()).toEqual([]);
  });

  test("a changed card text in the millisecond of the close opens the blocker", () => {
    const w = world();
    w.text("one");
    w.session("s1");
    const first = w.open().blocker;
    w.store.closeBlocker(first.id, "gone", "self");
    w.text("two");
    expect(w.open().fresh).toBe(true);
  });

  test("a changed card text opens the blocker", () => {
    const w = world();
    w.closedOne();
    w.text("two");
    expect(w.open().fresh).toBe(true);
    expect(w.suppressed()).toEqual([]);
  });

  test("a new session opens the blocker", () => {
    const w = world();
    w.closedOne();
    w.session("s2");
    expect(w.open().fresh).toBe(true);
  });

  test("a different detail opens the blocker", () => {
    const w = world();
    w.closedOne();
    expect(w.open("move failed for A-1 on 3 passes in a row: y").fresh).toBe(true);
  });

  test("an unreadable card text opens the blocker", () => {
    const w = world();
    w.clock.advance(MIN);
    w.session("s1");
    const first = w.open().blocker; // no card text is stored: it cannot be read
    w.store.closeBlocker(first.id, "gone", "self");
    w.clock.advance(MIN);
    expect(w.open().fresh).toBe(true);
  });

  test("an unreadable newest session opens the blocker", () => {
    const w = world();
    w.closedOne();
    w.store.newestEngineerSession = () => {
      throw new Error("unreadable");
    };
    expect(w.open().fresh).toBe(true);
  });

  test("an open blocker of the same card and cause still gets no second one", () => {
    const w = world();
    const first = w.open().blocker;
    expect(w.open().blocker.id).toBe(first.id);
    expect(w.store.listBlockers()).toHaveLength(1);
  });
});
