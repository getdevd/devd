/** The tick writes the landed cards to each worker that takes Engineers. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { publishLandedCards } from "../../../src/tick/landed-cards.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const config: Config = {
  machines: {
    w1: { slots: 2, ssh, engineers: true, repos: {} },
    w2: { slots: 2, ssh, engineers: false, repos: {} },
  },
};

/** Two clock readings, in ms, so the landed seconds differ. */
const A1_AT = 1_700_000_123_000;

function rig() {
  const dir = tempDir();
  const clock = new FakeClock(A1_AT);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendEvent("card.landed", { card: "A-1" });
  // A landing that no PASS settled is not listed; a `card.done` after it settles it.
  store.appendEvent("card.done", { card: "A-1" });
  store.appendEvent("card.landed", { card: "A-2" });
  store.insertSession({
    session_id: "s-2",
    name: "eng:A-2",
    role: "engineer",
    card_id: "A-2",
    project: "p",
    machine: "w1",
    runtime: "fake",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  // A landing row alone is written before the push: it never lists a card.
  store.recordLanding(CardId.parse("A-3"), "a".repeat(40));
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const writes: [string, string][] = [];
  const ctx: TickCtx = {
    config,
    env: { HOME: dir },
    tracker: fakeFactory({}).factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock: new FakeClock(1), runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: never,
      raiseCap: never,
      spawn: never,
      worker: {
        live: never,
        stopUnit: never,
        publishLandedCards: async (alias, text) => {
          writes.push([alias, text]);
          return true;
        },
      },
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  return { ctx, store, writes };
}

describe("publishLandedCards", () => {
  test("writes the landed cards that have no live session to each worker that takes Engineers", async () => {
    const r = rig();
    await publishLandedCards(r.ctx);
    expect(r.writes).toEqual([["w1", "A-1 1700000123\n"]]);
  });

  test("a failed store read writes nothing, so the file ages", async () => {
    const r = rig();
    r.store.landedCardsWithoutSession = () => {
      throw new Error("read failed");
    };
    await publishLandedCards(r.ctx);
    expect(r.writes).toEqual([]);
  });
});
