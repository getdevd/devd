/**
 * Each TL wake that reaches its candidate list logs one record: the tracker reads, the picks in
 * order with why each was passed over, and the card chosen, which is the card the wake names.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { newTally, type TlWakeRead } from "../../../src/tick/pass.ts";
import { wakeIdleTl } from "../../../src/tick/tl-wake.ts";
import type { TrackerState } from "../../../src/trackers/tracker.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const STATES: TrackerState[] = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const M1 = { projectId: "pr1", milestone: "M1", milestoneOrder: 1 };
const M2 = { projectId: "pr2", milestone: "N1", milestoneOrder: 1 };

function world(states: readonly TrackerState[] = STATES) {
  const dir = tempDir();
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 1, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  store.setIdleSince("tl-p", NOW - 120_000);
  const fake = new FakeTracker(states);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  const records: TlWakeRead[] = [];
  const told: string[] = [];
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    boxCounts: new Map([
      ["hq", { n: 0, cap: 4 }],
      ["w1", { n: 0, cap: 1 }],
    ]),
    tell: async (argv) => {
      told.push(argv[2] ?? "");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    wakeRead: (r) => records.push(r),
  };
  const woken = () =>
    store
      .eventsOfKind("tick.act")
      .filter((e) => e.data.action === "tlwake")
      .map((e) => e.data.card);
  return { ctx, store, fake, clock, records, told, woken };
}

describe("the TL wake read record", () => {
  test("names the reads, the picks with their exclusions, and the card the wake names", async () => {
    const w = world();
    w.ctx.config.tick = { groom_wakes_per_hour: 1 };
    w.fake.put("A-1", "Todo", "first", "", M1);
    w.fake.put("A-2", "Backlog", "groom one", "", M1);
    w.fake.put("A-3", "Backlog", "groom two", "", M2);
    w.fake.put("A-4", "Todo", "second", "", M1);

    await wakeIdleTl(w.ctx, "p", []);
    expect(w.records).toHaveLength(1);
    const first = w.records[0];
    expect(first).toMatchObject({
      project: "p",
      base_calls: 2,
      milestone_projects: ["pr1", "pr2"],
      chosen: "A-1",
    });
    expect(first?.picks.map((p) => [p.card, p.groom, p.excluded])).toEqual([
      ["A-1", false, null],
      ["A-4", false, null],
      ["A-2", true, null],
      ["A-3", true, null],
    ]);
    expect(w.woken()).toEqual(["A-1"]);

    // A minute later A-1 is still suppressed; A-4 is named. The groom wake has room.
    w.clock.advance(MIN);
    await wakeIdleTl(w.ctx, "p", []);
    expect(w.records[1]?.picks.map((p) => p.excluded)).toEqual(["suppressed", null, null, null]);
    expect(w.records[1]?.chosen).toBe("A-4");
    expect(w.woken()).toEqual(["A-1", "A-4"]);

    // Next: both ready cards suppressed, A-2 groomed; then the groom limit excludes A-3.
    w.clock.advance(MIN);
    await wakeIdleTl(w.ctx, "p", []);
    expect(w.records[2]?.chosen).toBe("A-2");
    w.clock.advance(MIN);
    await wakeIdleTl(w.ctx, "p", []);
    expect(w.records[3]?.picks.map((p) => p.excluded)).toEqual([
      "suppressed",
      "suppressed",
      "groom-limit",
      "groom-limit",
    ]);
    expect(w.records[3]?.chosen).toBeNull();
    expect(w.woken()).toEqual(["A-1", "A-4", "A-2"]);
    for (const r of w.records) expect(r.duration_ms).toBeGreaterThanOrEqual(0);
  });

  test("a failed read logs no picks and no card, and wakes nobody", async () => {
    const w = world(STATES.filter((s) => s.name !== "Todo"));
    w.fake.put("A-1", "In Review", "review");
    await wakeIdleTl(w.ctx, "p", []);
    expect(w.records).toEqual([
      expect.objectContaining({ project: "p", base_calls: 1, picks: [], chosen: null }),
    ]);
    expect(w.woken()).toEqual([]);
  });

  test("a wake that stops before the candidate list logs nothing", async () => {
    const w = world();
    w.store.setIdleSince("tl-p", NOW - 30_000);
    w.fake.put("A-1", "Todo", "first", "", M1);
    await wakeIdleTl(w.ctx, "p", []);
    expect(w.records).toEqual([]);
  });

  test("a record that throws does not change the wake", async () => {
    const w = world();
    const ctx: SlotCtx = {
      ...w.ctx,
      wakeRead: () => {
        throw new Error("log down");
      },
    };
    w.fake.put("A-1", "Todo", "first", "", M1);
    await wakeIdleTl(ctx, "p", []);
    expect(w.woken()).toEqual(["A-1"]);
    expect(w.told).toHaveLength(1);
  });
});
