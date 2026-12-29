/** A read quota deferral in the blocker step is a wait for the next pass, never an error. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import type { LinearId } from "../../../src/core/ids.ts";
import type { Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import { TickDeferred } from "../../../src/tick/calls.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import type { TrackerCardDetail, TrackerError } from "../../../src/trackers/tracker.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const COUNT = 60;
const QUOTA = 50;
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

/** A tracker whose `card` read is refused once the pass has used its quota, or fails by a plan. */
class QuotaTracker extends FakeTracker {
  reads = 0;
  quota = QUOTA;
  broken = new Set<string>();
  override async card(id: LinearId): Promise<Result<TrackerCardDetail, TrackerError>> {
    if (this.reads >= this.quota)
      throw new TickDeferred(`${id}: the pass already started ${this.quota} reads`);
    this.reads++;
    if (this.broken.has(id)) throw new Error(`read of ${id} broke`);
    return super.card(id);
  }
}

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new QuotaTracker([
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  const ids: number[] = [];
  for (let i = 1; i <= COUNT; i++) {
    fake.put(`A-${i}`, "Doing", `card ${i}`, "text");
    ids.push(
      openBlocker(store, {
        card: `A-${i}`,
        project: "p",
        cause: "spec-review.origin",
        detail: "detail",
        remedy: { kind: "card-edit", text: "remove x" },
        check: { kind: "origin" },
      }).blocker.id,
    );
  }
  const { factory } = fakeFactory({ c: fake });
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
    seams: { originCheck: async () => "the card does not match origin" },
  });
  const pass = async () => {
    clock.advance(31 * MIN);
    fake.reads = 0;
    await blockerPass(ctx);
  };
  const owners = () => ids.map((id) => store.getBlocker(id)?.owner);
  return { store, fake, ctx, pass, owners, ids };
}

const count = (owners: (string | undefined)[], owner: string) =>
  owners.filter((o) => o === owner).length;

describe("blocker step and the read quota", () => {
  test("a deferral leaves the rest overdue with the TL, stores no error, and the next pass finishes", async () => {
    const w = world();
    await w.pass(); // the deadlines of all 60 are past
    expect(count(w.owners(), "em")).toBe(QUOTA);
    expect(count(w.owners(), `tl:p`)).toBe(COUNT - QUOTA);
    expect(w.ctx.tally.errors).toBe(0);
    const ticks = w.store.eventsOfKind("tick.blocker");
    expect(ticks.length).toBe(1);
    expect(w.store.eventsOfKind("tick.error").length).toBe(0);
    await w.pass();
    expect(count(w.owners(), "em")).toBe(COUNT);
    expect(w.ctx.tally.errors).toBe(0);
  });

  test("another error stores one error for its blocker and the loop goes on", async () => {
    const w = world();
    w.fake.broken.add("A-3");
    await w.pass();
    expect(w.ctx.tally.errors).toBe(1);
    expect(w.store.eventsOfKind("tick.blocker").length).toBe(1);
    expect(w.store.getBlocker(w.ids[3] ?? 0)?.owner).toBe("em");
  });
});
