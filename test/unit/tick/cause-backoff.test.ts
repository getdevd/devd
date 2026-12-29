/** An unchanged refusal cause backs off, clears on a fix and opens a fresh episode when it recurs. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import {
  backedOff,
  clearCause,
  openEpisode,
  recordCheck,
} from "../../../src/tick/cause-backoff.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;

test("waits double, a changed view lifts the wait, a clear and recurrence open a new episode", () => {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const first = recordCheck(store, "A-1", "no-fit", clock.now(), "v1");
  expect(first.opened).toBe(true);
  const waits: number[] = [];
  for (let i = 0; i < 5; i++) {
    let waited = 0;
    // Bounded: a wait that never ends fails the test instead of hanging it.
    for (let m = 0; m < 120 && backedOff(store, "A-1", clock.now(), "v1"); m++) {
      clock.advance(MIN);
      waited++;
    }
    expect(backedOff(store, "A-1", clock.now(), "v1")).toBe(false);
    waits.push(waited);
    expect(recordCheck(store, "A-1", "no-fit", clock.now(), "v1").opened).toBe(false);
  }
  expect(waits).toEqual([1, 2, 4, 8, 16]);
  // A changed view is checked on the next pass, with no wait.
  expect(backedOff(store, "A-1", clock.now(), "v2")).toBe(false);
  clearCause(store, "A-1");
  expect(openEpisode(store, "A-1")).toBeNull();
  const again = recordCheck(store, "A-1", "no-fit", clock.now(), "v2");
  expect(again.opened).toBe(true);
  expect(again.episode.id).not.toBe(first.episode.id);
  store.close();
});
