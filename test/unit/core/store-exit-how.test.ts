import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type ExitReason, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TL = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CARD = "A-1";

/** An Engineer that reported a block, exited, and was resumed. */
function resumedAfterBlock() {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: ID,
    name: `eng:${CARD}`,
    role: "engineer",
    card_id: CARD,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: "/w",
    status: "running",
    started_at: 1_000,
  });
  const block = (reason: string) =>
    store.appendEvent("card.blocked", { card: CARD, session: ID, reason });
  const exit = (reason: ExitReason | null) => store.recordSessionExit(ID, reason);
  const told = () => store.messagesOf(["tl:p"]).map((m) => m.text);
  block("old question");
  exit(null);
  expect(store.markSessionResumed(ID)).toBe(true);
  return { store, block, exit, told };
}

describe("the exit notice to the tech lead after a resume", () => {
  test("the first exit carries the block of its own attempt", () => {
    const r = resumedAfterBlock();
    expect(r.told()).toEqual([`${CARD} ended (blocked: old question)`]);
  });

  test("a done exit with no done event says done, not the earlier block", () => {
    const r = resumedAfterBlock();
    r.store.appendEvent("card.held", { card: CARD, session: ID, reason: "no PASS" });
    r.exit("done");
    expect(r.told().at(-1)).toBe(`${CARD} ended (done)`);
  });

  test("a process that goes with no outcome says process gone, not the earlier block", () => {
    const r = resumedAfterBlock();
    r.exit(null);
    expect(r.told().at(-1)).toBe(`${CARD} ended (process gone)`);
    expect(r.told()).toHaveLength(2);
  });

  test("an exit given as blocked with no new block keeps the latest block text", () => {
    const r = resumedAfterBlock();
    r.exit("blocked");
    expect(r.told().at(-1)).toBe(`${CARD} ended (blocked: old question)`);
    // The start replay finds that notice by its exact text and sends no second one.
    r.store.insertSession({
      session_id: TL,
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: TL,
      cwd: "/w",
      status: "running",
      started_at: 1_000,
    });
    expect(r.store.replayToTl(TL)).toBe(0);
    expect(r.store.messagesOf(["tl:p", TL])).toHaveLength(2);
  });

  test("a new block in the resumed attempt carries its own reason", () => {
    const r = resumedAfterBlock();
    r.block("new question");
    r.exit(null);
    expect(r.told().at(-1)).toBe(`${CARD} ended (blocked: new question)`);
  });
});
