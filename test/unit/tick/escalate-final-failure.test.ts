/** An escalation that can never succeed ends once; one that can pass later keeps its retry. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { refusalLogOf, scopeTracker } from "../../../src/trackers/scope.ts";
import type { Tracker, TrackerFactory } from "../../../src/trackers/tracker.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const STATES = [{ id: "todo", name: "Todo" }];
const config: Config = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "AGX",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/p", connection: "c" } },
};

function rig(card: string, wrap?: (fake: FakeTracker, store: Store) => Tracker) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const tracker = wrap === undefined ? fake : wrap(fake, store);
  const factory: TrackerFactory = () => tracker;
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
  const b = openBlocker(store, {
    card,
    project: "p",
    cause: "unknown-deploy-check",
    detail: "d",
    remedy: { kind: "none" },
    check: { kind: "holder-answer" },
  }).blocker;
  const pass = async () => {
    clock.advance(31 * MIN);
    await blockerPass(ctx);
  };
  const count = (op: string) => fake.calls.filter((c) => c.op === op).length;
  const errors = () => store.eventsOfKind("tick.error").filter((e) => e.data.stage === "escalate");
  return { store, fake, b, pass, count, errors };
}

describe("a final escalation failure", () => {
  test("a read that finds no card ends once", async () => {
    const r = rig("PROOF-12");
    await r.pass();
    expect(r.store.getBlocker(r.b.id)).toMatchObject({ state: "open", owner: "em" });
    const refused = r.store.eventsOfKind("blocker.refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.data.card).toBe("PROOF-12");
    expect(r.count("comment")).toBe(0);
    expect(r.count("card")).toBe(1);
    await r.pass();
    expect(r.count("card")).toBe(1);
    expect(r.errors()).toHaveLength(1);
  });

  test("a post refused as out of scope ends once", async () => {
    const r = rig("MOX-2563");
    r.fake.put("MOX-2563", "Todo", "t", "");
    r.fake.failOps.add("comment");
    r.fake.failOnlyWith = { kind: "out-of-scope", id: "MOX-2563", action: "comment", detail: "no" };
    await r.pass();
    expect(r.store.getBlocker(r.b.id)).toMatchObject({ state: "open", owner: "em" });
    expect(r.store.eventsOfKind("blocker.refused")).toHaveLength(1);
    expect(r.count("comment")).toBe(1);
    await r.pass();
    expect(r.count("comment")).toBe(1);
    expect(r.errors()).toHaveLength(1);
  });

  test("the real scope guard sends no comment and no write to the tracker", async () => {
    const r = rig("MOX-2563", (fake, store) =>
      scopeTracker(fake, { owns: { teams: ["AGX"] }, log: refusalLogOf(store), team: () => "AGX" }),
    );
    r.fake.put("MOX-2563", "Todo", "t", "");
    await r.pass();
    await r.pass();
    expect(r.store.getBlocker(r.b.id)).toMatchObject({ state: "open", owner: "em" });
    expect(r.store.eventsOfKind("blocker.refused")).toHaveLength(1);
    expect(r.count("comment")).toBe(0);
    const reads = ["card", "states", "projects", "milestones"];
    expect(r.fake.calls.filter((c) => !reads.includes(c.op))).toHaveLength(0);
    expect(r.errors()).toHaveLength(1);
  });

  test("a failure that can pass later keeps its retry", async () => {
    const r = rig("MOX-2563");
    r.fake.put("MOX-2563", "Todo", "t", "");
    r.fake.failWith = { kind: "request-failed", detail: "down" };
    await r.pass();
    await r.pass();
    expect(r.count("card")).toBe(2);
    expect(r.store.getBlocker(r.b.id)).toMatchObject({ state: "open" });
    expect(r.store.getBlocker(r.b.id)?.owner.startsWith("tl:")).toBe(true);
    expect(JSON.stringify(r.errors()[0]?.data)).toContain("request-failed");
    r.fake.failWith = null;
    await r.pass();
    expect(r.store.getBlocker(r.b.id)?.owner).toBe("em");
    expect(r.store.eventsOfKind("blocker.refused")).toHaveLength(0);
  });
});
