/** The blocked-no-ask audit skips a session whose card the tracker cache records as terminal. */
import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const ENG = "00000000-0000-4000-8000-0000000000e1";

/** A gone Engineer blocked 30 minutes with no ask; the cache holds `state` for its card, if any. */
function world(state: string | null) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  if (state !== null)
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: "s",
      state_name: state,
      url: "u",
      refreshed_at: START,
    });
  store.insertSession({
    session_id: ENG,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: START,
  });
  store.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "why" });
  store.recordSessionExit(ENG, null);
  clock.advance(30 * MIN);
  return { store, now: clock.now() };
}

async function found(state: string | null): Promise<string[]> {
  const mod = await import("../../../src/tick/audit.ts").catch(() => null);
  expect(mod?.blockedNoAsk).toBeDefined();
  const w = world(state);
  return (mod?.blockedNoAsk(w.store, w.now) ?? []).map((s) => s.session_id);
}

describe("blocked-no-ask on terminal cards", () => {
  test("a Canceled card raises no audit", async () => {
    expect(await found("Canceled")).toEqual([]);
  });

  test("a Done card raises no audit", async () => {
    expect(await found("Done")).toEqual([]);
  });

  test("an In Progress card, or a card with no record, still raises it", async () => {
    expect(await found("In Progress")).toEqual([ENG]);
    expect(await found(null)).toEqual([ENG]);
  });

  test.each(["Canceled", "Done", "In Progress", null])(
    "the check makes no tracker request for a card in state %p",
    async (state) => {
      const mod = await import("../../../src/tick/audit.ts").catch(() => null);
      expect(mod?.blockedNoAsk).toBeDefined();
      const w = world(state);
      const fetchSpy = spyOn(globalThis, "fetch");
      try {
        mod?.blockedNoAsk(w.store, w.now);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );
});
