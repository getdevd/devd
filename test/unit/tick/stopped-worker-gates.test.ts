/** A stopped worker starts when work waits behind a skip gate of `fillSlots`, and not behind an owner gate. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceStarts } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const sid = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const provider: NonNullable<Config["machines"]>[string]["provider"] = {
  kind: "gce",
  project: "g",
  zone: "z",
  instance: "i",
  account: "a",
};

type Opts = {
  /** An Engineer runs on w1 and holds its only slot. */
  readonly full?: boolean;
  /** A ready card waits. */
  readonly ready?: boolean;
  /** A cap-blocked Engineer waits for a resume slot (skip reason `slot-wait`). */
  readonly waiter?: boolean;
  /** A stopped Engineer that the ranked pick resumes (skip reason `ranked-resume`). */
  readonly ranked?: boolean;
  readonly gate?: Gate;
};
type Gate = "auto-spawn-off" | "day-cap" | "budget-ended";
const OWNER_GATES: readonly Gate[] = ["auto-spawn-off", "day-cap"];
const GATES: readonly Gate[] = ["auto-spawn-off", "day-cap", "budget-ended"];

function world(o: Opts) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const ssh = { host: "h", user: "u", key: "/k" };
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: { slots: 1, ssh, provider, repos: { p: ["/r/p"] } },
    w2: { slots: 1, ssh, provider, repos: { p: ["/r/p"] } },
  };
  const config: Config = {
    linear: { key_file: keyFile },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: {
      p: {
        repo: "/r/p",
        connection: "c",
        ...(o.gate === "auto-spawn-off" ? { tick: { auto_spawn: false } } : {}),
      },
    },
    tick: { auto_spawn: true },
    machines,
    maxEngineers: 4,
    ...(o.ranked === true ? { rank: { keys: ["started"] } } : {}),
    // A negative cap is passed by any cost, so the day cap holds.
    ...(o.gate === "day-cap" ? { spend: { day_usd: -1 } } : {}),
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.setMachinePower({
    machine: "w1",
    state: "running",
    changed_at: START,
    idle_polls: 0,
    idle_since: null,
  });
  store.setMachinePower({
    machine: "w2",
    state: "stopped",
    changed_at: START,
    idle_polls: 0,
    idle_since: null,
  });
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  const runner = new StubRunner();
  const add = (n: number, card: string, status: "running" | "gone") => {
    insertOpen(store, {
      session_id: sid(n),
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "w1",
      runtime: "fake",
      handle: "h",
      cwd: "/r/p",
      status: "running",
      started_at: START,
    });
    if (status === "gone") store.recordSessionExit(sid(n), null);
    else runner.status_.set(sid(n), "running");
  };
  const rows: Record<string, unknown>[] = [];
  if (o.full === true) add(1, "R-1", "running");
  if (o.waiter === true) {
    add(50, "A-50", "gone");
    fake.put("A-50", "In Progress", "waiting");
    store.appendEvent("review.refused", { card: "A-50", reason: "cap-reached" });
    store.appendEvent("card.blocked", { card: "A-50", session: sid(50), reason: "cap" });
    rows.push({
      project: "p",
      card_id: "A-50",
      machine: "w1",
      attention: "blocked",
      blocked_reason: "cap",
      unread_count: 0,
    });
  }
  if (o.ranked === true) {
    add(60, "G-1", "gone");
    fake.put("G-1", "In Progress", "stopped");
  }
  if (o.ready === true) fake.put("B-1", "Todo", "ready");
  addLiveTl(store, ["p"], clock.now(), runner);
  const ensured: string[] = [];
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async (alias) => {
      // A resume calls `ensure` for its own running machine; only a stopped worker counts here.
      if (store.getMachinePower(alias)?.state === "stopped") ensured.push(alias);
      return ok(undefined);
    },
  };
  const calls = new TickCalls(clock, { rowsMs: 1000 });
  calls.holdBack(1);
  const ctx: TickCtx = {
    config,
    tracker: calls.tracker(fakeFactory({ c: fake }).factory),
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    calls,
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () =>
          ok({
            result: "ok",
            sessions: [],
            foreign: [],
            load1: 0,
            cores: 1,
            box: { n: 0, cap: 9 },
          }),
        stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
    phase: (phase) => {
      if (o.gate === "budget-ended" && phase === "restartGoneTl") clock.advance(1000);
    },
  };
  const skips = () => store.eventsOfKind("tick.start-skipped").map((e) => e.data.reason);
  return { ctx, ensured, skips, store };
}

describe("C1: a ready card waits behind a skip gate", () => {
  test("ranked-resume: one start", async () => {
    const w = world({ ranked: true, ready: true });
    await produceStarts("p", w.ctx);
    expect(w.skips()).toContain("ranked-resume");
    expect(w.ensured).toEqual(["w2"]);
    w.store.close();
  });

  test("slot-wait: one start", async () => {
    const w = world({ full: true, waiter: true, ready: true });
    await produceStarts("p", w.ctx);
    expect(w.skips()).toContain("slot-wait");
    expect(w.ensured).toEqual(["w2"]);
    w.store.close();
  });
});

describe("C2: a resume waits for a slot and no card is ready", () => {
  test("one start", async () => {
    const w = world({ full: true, waiter: true });
    await produceStarts("p", w.ctx);
    expect(w.skips()).toContain("slot-wait");
    expect(w.ensured).toEqual(["w2"]);
    w.store.close();
  });
});

describe("C3: an owner or data gate starts no worker", () => {
  for (const gate of GATES)
    test(gate, async () => {
      const w = world({ full: true, ready: true, gate });
      await produceStarts("p", w.ctx);
      expect(w.skips()).toContain(gate);
      expect(w.ensured).toEqual([]);
      w.store.close();
    });

  // The slot wait is checked before the owner gates: they must still hold the start.
  for (const gate of OWNER_GATES)
    test(`${gate} with a resume that waits for a slot`, async () => {
      const w = world({ full: true, waiter: true, gate });
      await produceStarts("p", w.ctx);
      expect(w.skips()).toContain("slot-wait");
      expect(w.ensured).toEqual([]);
      w.store.close();
    });
});
