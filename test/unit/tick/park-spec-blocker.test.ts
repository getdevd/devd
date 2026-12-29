/** A parked card holds no open spec-review blocker and opens none. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import type { Refusal } from "../../../src/core/refusal.ts";
import { Store } from "../../../src/core/store.ts";
import { type BlockerSpec, openBlocker, openRefusalBlocker } from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import { recordPark, recordUnpark } from "../../../src/tick/park.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const config: Config = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/p", connection: "c" } },
};
const CARD = "c_AGX-1";

function setup() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const { factory } = fakeFactory({ c: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const ctx = loose<TickCtx>({
    config,
    env: { K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: { errors: 0, errorEvents: 0 },
    seams: {},
  });
  return { clock, store, ctx };
}

const refusalOf = (cause: string): Refusal => ({
  code: "x",
  cause,
  remedy: { kind: "none" },
  detail: "d",
  valid: "v",
  next: "n",
});
const park = (store: Store, card = CARD) =>
  recordPark(store, { card, project: "p", reason: "off focus", by: "tl", until: null });
const spec = (card: string, cause: string): BlockerSpec => ({
  card,
  project: "p",
  cause,
  detail: "d",
  remedy: { kind: "none" },
  check: { kind: "holder-answer" },
});

describe("park and spec-review blockers", () => {
  test("a parked card gets no spec-review blocker; unparked it does; other causes do", () => {
    const { store } = setup();
    park(store);
    expect(openRefusalBlocker(store, "p", CARD, refusalOf("spec-review.symptom"))).toBeNull();
    expect(openRefusalBlocker(store, "p", CARD, refusalOf("stall"))).not.toBeNull();
    recordUnpark(store, CARD, "p", "tl");
    expect(openRefusalBlocker(store, "p", CARD, refusalOf("spec-review.symptom"))).not.toBeNull();
  });

  test("a park closes the spec-review blocker only", async () => {
    const { store, ctx, clock } = setup();
    const a = openBlocker(store, spec(CARD, "spec-review.unchanged")).blocker;
    const s = openBlocker(store, spec(CARD, "stall")).blocker;
    const other = openBlocker(store, spec("c_AGX-2", "spec-review.symptom")).blocker;
    park(store);
    clock.advance(MIN);
    await blockerPass(ctx);
    expect(store.getBlocker(a.id)).toMatchObject({
      state: "closed",
      closing_fact: "card is parked",
    });
    expect(store.getBlocker(s.id)?.state).toBe("open");
    expect(store.getBlocker(other.id)?.state).toBe("open");
  });

  test("after park, close and unpark, the same refusal opens a new blocker", async () => {
    const { store, ctx, clock } = setup();
    store.saveCardText({
      card_id: CARD,
      connection: "c",
      title: "t",
      description: "## Goal\n\nx\n",
      saved_at: clock.now(),
    });
    // An Engineer session and a text revision make a repeat of a closed blocker a suppressed one.
    store.insertSession({
      session_id: "s1",
      name: "eng:s1",
      role: "engineer",
      card_id: CARD,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
    const first = openRefusalBlocker(store, "p", CARD, refusalOf("spec-review.symptom"));
    if (first === null) throw new Error("no blocker");
    park(store);
    clock.advance(MIN);
    await blockerPass(ctx);
    expect(store.getBlocker(first.id)?.state).toBe("closed");
    recordUnpark(store, CARD, "p", "tl");
    const again = openRefusalBlocker(store, "p", CARD, refusalOf("spec-review.symptom"));
    expect(again).not.toBeNull();
    expect(again?.id).not.toBe(first.id);
    expect(again?.state).toBe("open");
  });
});
