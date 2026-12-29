/** The ready-no-engineer audit names only a card the tick could start, read from the live tracker. */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { auditState, type ReadyCtx, readyNoEngineer } from "../../../src/tick/audit.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { GROOMED } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;

/** The check's answer; a base that cannot take this context answers "threw", which fails by assertion. */
const check = (ctx: ReadyCtx, now: number): Promise<string | null> =>
  Promise.resolve()
    .then(async () => (await readyNoEngineer(ctx, now))?.card ?? null)
    .catch(() => "threw");

const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** The live tracker of connection `c`; this file stands alone so a base checkout can run it. */
function auditBoard(store: Store) {
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const env = { HOME: tempDir(), KEY: "k" };
  /** Puts the card live in `state`; a Todo card also gets a passed spec review. */
  const put = (card: string, state = "Todo") => {
    fake.put(card, state, "t", GROOMED);
    if (state === "Todo") {
      store.addSpecReview({
        card_id: card,
        round: store.specReviewsForCard(card).length + 1,
        verdict: "PASS",
        reply: "",
        draft_sha256: createHash("sha256").update(GROOMED).digest("hex"),
        draft: null,
      });
      seedSpecState(store, card, "PASS");
    }
  };
  /** The stored copy of the card, as the last tracker read left it. */
  const stored = (card: string, state = "Todo") =>
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(card),
      title: "t",
      state_id: "s",
      state_name: state,
      url: "u",
      refreshed_at: 0,
    });
  return { fake, factory, env, put, stored };
}

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const board = auditBoard(store);
  // The check reads only the store, the config, the tracker and the clock.
  const ctx: ReadyCtx = {
    store,
    config: Config.parse({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r/o/p", connection: "c" } },
      tick: { auto_spawn: true },
    }),
    env: board.env,
    tracker: board.factory,
    life: { clock },
  };
  /** Two passes 11 minutes apart, as the tick makes them; the second one's answer. */
  const twice = async () => {
    await check(ctx, clock.now());
    clock.advance(11 * MIN);
    return check(ctx, clock.now());
  };
  return { store, board, ctx, clock, twice };
}

describe("the live tracker decides", () => {
  test("a stored Todo card that is Done live is not named and the record is cleared", async () => {
    const w = world();
    w.board.stored("X-1", "Todo");
    w.board.put("X-1", "Done");
    w.store.appendEvent("tick.audit", { check: "no-engineers", since: START - 11 * MIN });
    expect(await check(w.ctx, w.clock.now() + 11 * MIN)).toBeNull();
    expect(auditState(w.store, "no-engineers").since).toBeNull();
  });

  test("a plain Todo card starts the clock and is named after 10 minutes", async () => {
    const w = world();
    w.board.put("X-1");
    expect(await w.twice()).toBe("X-1");
  });

  test("a failed live read names nothing and keeps the record", async () => {
    const w = world();
    w.board.put("X-1");
    await check(w.ctx, w.clock.now());
    const since = auditState(w.store, "no-engineers").since;
    expect(since).toBe(START);
    w.board.fake.failWith = { kind: "request-failed", detail: "down" };
    w.clock.advance(11 * MIN);
    expect(await check(w.ctx, w.clock.now())).toBeNull();
    expect(auditState(w.store, "no-engineers").since).toBe(since);
  });
});

describe("a Todo card the tick would not start never starts the clock", () => {
  const cases: [string, (w: ReturnType<typeof world>) => void][] = [
    [
      "parked",
      (w) => {
        w.board.put("X-1");
        w.store.appendEvent("card.parked", { card: "X-1", project: "p", reason: "wait" });
      },
    ],
    [
      "blocked by an open card",
      (w) => {
        w.board.put("X-1");
        w.board.fake.put("B-1", "In Progress");
        w.board.fake.put("X-1", "Todo", "t", GROOMED, { blockedByCards: ["B-1"] });
      },
    ],
    [
      "a parent card with no passed spec review",
      (w) => {
        w.board.fake.put("X-1", "Todo", "t", "parent");
        w.board.fake.put("X-2", "Backlog", "t", "child", { parent: "X-1" });
      },
    ],
    [
      "no passed spec review",
      (w) => {
        w.board.fake.put("X-1", "Todo", "t", "draft");
      },
    ],
  ];
  for (const [name, setup] of cases)
    test(name, async () => {
      const w = world();
      setup(w);
      expect(await w.twice()).toBeNull();
      expect(auditState(w.store, "no-engineers").since).toBeNull();
    });
});
