import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const FIRST = "a".repeat(40);
const REPAIR = "c".repeat(40);

function fresh(): Store {
  const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

const finish = (s: Store, commit: string, merge_time: number) =>
  s.finishLanding({
    card_id: CARD,
    commit,
    repo: "/r/a",
    merge_time,
    card_class: "1-3",
    connection: "one",
  });

const landedEvents = (s: Store) => s.eventsOfKind("card.landed").length;

describe("finishLanding of a card of several repositories", () => {
  test("the first landing writes the commit, the merge and one card.landed; a repeat adds nothing", () => {
    const s = fresh();
    finish(s, FIRST, 100);
    finish(s, FIRST, 100);
    expect(s.landingCommit(CARD)).toBe(FIRST);
    expect(s.getCard(CARD)?.merge_time).toBe(100);
    expect(landedEvents(s)).toBe(1);
  });

  test("another commit after the card landed is a new landing in one step; the merge time stays", () => {
    const s = fresh();
    finish(s, FIRST, 100);
    finish(s, REPAIR, 200);
    expect(s.landingCommit(CARD)).toBe(REPAIR);
    expect(s.getCard(CARD)?.merge_time).toBe(100);
    expect(landedEvents(s)).toBe(2);
    finish(s, REPAIR, 200);
    expect(landedEvents(s)).toBe(2);
  });

  test("a provisional commit written before the card landed is replaced by the landed one", () => {
    const s = fresh();
    s.recordLanding(CARD, FIRST);
    finish(s, REPAIR, 100);
    expect(s.landingCommit(CARD)).toBe(REPAIR);
    expect(landedEvents(s)).toBe(1);
  });
});
