import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TL1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const TL2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const R = "need a key";
const OLD = `C-1 ended (blocked: ${R})`;

const row = (over: Partial<NewSession>): NewSession => ({
  session_id: ENG,
  name: "eng:C-1",
  role: "engineer",
  card_id: "C-1",
  project: "p",
  machine: "hq",
  runtime: "fake",
  handle: ENG,
  cwd: "/w",
  status: "running",
  started_at: 1_000,
  ...over,
});

/** A project with TL1 and a blocked Engineer of C-1 whose ask reached `tl:p`. */
function setup() {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(row({ session_id: TL1, name: "tl:p", role: "tl", card_id: null }));
  store.insertSession(row({}));
  store.appendEvent("card.blocked", { card: "C-1", session: ENG, reason: R });
  const ask = () =>
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ENG,
      to: "tl:p",
      text: `${R}\nCard: C-1; project: p`,
    });
  /** TL1 ends and TL2 starts; returns the replay's count. */
  const handover = () => {
    expect(store.recordSessionExit(TL1, "stop")).toBe(true);
    store.insertSession(
      row({ session_id: TL2, name: "tl:p", role: "tl", card_id: null, started_at: 2_000 }),
    );
    return store.replayToTl(TL2);
  };
  const notices = () =>
    store
      .messagesOf(["tl:p", TL1, TL2])
      .filter((m) => m.from_addr === "devd")
      .map((m) => [m.to_addr, m.text]);
  return { store, ask, handover, notices };
}

describe("the TL start replay and the short blocked notice", () => {
  test("the earlier TL got the new-form notice: no new notice", () => {
    const t = setup();
    const id = t.ask();
    expect(t.store.recordSessionExit(ENG, null)).toBe(true);
    expect(t.notices()).toEqual([["tl:p", `C-1 ended (blocked: see ask ${id})`]]);
    expect(t.handover()).toBe(0);
    expect(t.notices()).toEqual([["tl:p", `C-1 ended (blocked: see ask ${id})`]]);
  });

  test("a retried ask after the notice: the notice naming the first ask still counts as told", () => {
    const t = setup();
    const first = t.ask();
    expect(t.store.recordSessionExit(ENG, null)).toBe(true);
    // A retried devd stuck stores a second matching ask after the notice.
    const second = t.ask();
    expect(second).not.toBe(first);
    expect(t.handover()).toBe(0);
    expect(t.notices()).toEqual([["tl:p", `C-1 ended (blocked: see ask ${first})`]]);
  });

  test("the earlier TL got the old-form notice: no new notice", () => {
    const t = setup();
    // The exit came before the ask, so its notice quoted the reason.
    expect(t.store.recordSessionExit(ENG, null)).toBe(true);
    t.ask();
    expect(t.notices()).toEqual([["tl:p", OLD]]);
    expect(t.handover()).toBe(0);
    expect(t.notices()).toEqual([["tl:p", OLD]]);
  });

  test("no notice was sent and the ask exists: one new-form notice to the new TL", () => {
    const t = setup();
    const id = t.ask();
    // A stop by the EM sends no notice; the exit is still blocked.
    expect(t.store.recordSessionExit(ENG, "stop", "em")).toBe(true);
    expect(t.store.getSession(ENG)?.exit_reason).toBe("blocked");
    expect(t.notices()).toEqual([]);
    expect(t.handover()).toBe(1);
    expect(t.notices()).toEqual([[TL2, `C-1 ended (blocked: see ask ${id})`]]);
  });
});
