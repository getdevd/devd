/** The blocked-no-ask audit looks only at the newest Engineer session of a card. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { blockedNoAsk } from "../../../src/tick/audit.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function world() {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const engineer = (n: number, card: string) =>
    store.insertSession({
      session_id: id(n),
      name: `eng:${card}:${n}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
  const block = (n: number, card: string) => {
    store.appendEvent("card.blocked", { card, session: id(n), reason: "why" });
    store.recordSessionExit(id(n), null);
  };
  return { store, clock, engineer, block };
}

test("a blocked attempt that a newer Engineer of the card replaced raises no audit", () => {
  const w = world();
  w.engineer(1, "A-1");
  w.block(1, "A-1");
  w.engineer(2, "B-1");
  w.block(2, "B-1");
  w.clock.advance(MIN);
  // A-1 gets a newer attempt that is still running; B-1 does not.
  w.engineer(3, "A-1");
  w.clock.advance(30 * MIN);
  expect(blockedNoAsk(w.store, w.clock.now()).map((s) => s.session_id)).toEqual([id(2)]);
});

test("the newest attempt, when it is the one blocked, still raises the audit", () => {
  const w = world();
  w.engineer(1, "A-1");
  w.clock.advance(MIN);
  w.engineer(2, "A-1");
  w.block(2, "A-1");
  w.clock.advance(30 * MIN);
  expect(blockedNoAsk(w.store, w.clock.now()).map((s) => s.session_id)).toEqual([id(2)]);
});
