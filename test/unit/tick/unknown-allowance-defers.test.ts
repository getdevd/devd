/** When the day's remaining allowance cannot be read, new automatic starts wait and say why. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { dayCapHeld } from "../../../src/tick/spend.ts";
import { tempDir } from "../../helpers/tmp.ts";

function ctxWith(spend: Config["spend"], breakRead: boolean) {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  if (breakRead)
    store.listSessions = () => {
      throw new Error("ledger unreadable");
    };
  const ctx = {
    config: { spend },
    store,
    life: { clock },
    env: {},
    tally: newTally(),
    failed: false,
  };
  return { ctx, store };
}

test("an unreadable day spend holds new starts and records the reason", async () => {
  const { ctx, store } = ctxWith({ day_usd: 10 }, true);
  let held: boolean | undefined;
  try {
    held = dayCapHeld(ctx, "p");
  } catch {
    // A read that throws out of the rule holds nothing: the assertion below names it.
  }
  expect(held).toBe(true);
  const note = store.eventsOfKind("tick.deferral").at(-1);
  expect(String(note?.data.error)).toContain("allowance unknown");
});

test("a readable day spend under the cap holds nothing", async () => {
  const { ctx } = ctxWith({ day_usd: 10 }, false);
  expect(dayCapHeld(ctx, "p")).toBe(false);
});
