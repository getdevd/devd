import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { finishLanded } from "../../../src/tick/done.ts";
import { groomPass } from "../../../src/tick/groom.ts";
import { type GroomSeams, sha256 } from "../../../src/tick/groom-state.ts";
import { runGroomUnit } from "../../../src/tick/groom-unit.ts";
import { finishProject, newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { listCards } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeUnits, quiet } from "../../helpers/groom-units.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const COMMIT = "a".repeat(40);
const RESERVE = 15_000;
const TICK_RUN_WRITE_MS = 2_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

async function rig(names: string[]) {
  const mod = await import("../../../src/tick/rules.ts");
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  fake.put("A-1", "In Review");
  store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  store.recordLanding(CardId.parse("A-1"), COMMIT);
  store.recordPmvVerdict(
    {
      card_id: CardId.parse("A-1"),
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  writeFileSync(join(dir, "linear.key"), "key\n");
  const projects: NonNullable<Config["projects"]> = {};
  for (const name of names) {
    const repo = tempDir();
    mkdirSync(join(repo, ".devd"));
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({
        lint: ["l"],
        test: ["t"],
        test_report: "r.xml",
        release: { mode: "auto", staging_command: ["deploy"], after_commits: 1 },
      }),
    );
    projects[name] = { repo, connection: "c" };
  }
  const config: Config = {
    linear: { key_file: join(dir, "linear.key") },
    connections: { c: CONN },
    projects,
  };
  const calls = new TickCalls(clock);
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  /** The deploy step's one slow call: it waits `waitMs` on the virtual clock. */
  const heads: { at: number }[] = [];
  let waitMs = 30_000;
  const ctx: TickCtx = {
    config,
    env: { K: "k", HOME: dir },
    tracker: calls.tracker(factory),
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
      head: async () => {
        heads.push({ at: clock.now() });
        await calls.call("head", () => new Promise<void>((r) => clock.timer(waitMs, r)));
        return null;
      },
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
    calls,
  };
  const carry = { flags: [], rows: [], listOnce: listCards, forgetList: () => {} };
  const finish = (project: string) =>
    finishProject(
      { project, tally: newTally(), carry, unsetOpen: undefined },
      ctx,
      async (name, c, k) => {
        // The release step and the own-share steps run in their own pass steps, before the shared maintenance.
        await mod.produceRelease(name, c, k.flags);
        await mod.produceOwnShares(name, c, k);
        return mod.produceMaintenance(name, c, k);
      },
    );
  /**
   * Runs `work` and moves the virtual clock by 1 s per turn, as the real time would pass. It
   * gives up after 200 s of virtual time, so work that never settles fails the test.
   */
  const drive = async (work: Promise<unknown>, onTick: () => void = () => {}) => {
    let done = false;
    const run = work.finally(() => {
      done = true;
    });
    for (let turns = 0; !done; turns++) {
      for (let i = 0; i < 50; i++) await Promise.resolve();
      if (done) break;
      if (turns >= 200) throw new Error("the work did not settle in 200 s of virtual time");
      clock.advance(1_000);
      onTick();
    }
    await run;
  };
  const runs = () => store.eventsOfKind("tick.run").map((e) => e.data.project);
  return {
    store,
    fake,
    calls,
    ctx,
    clock,
    heads,
    finish,
    drive,
    runs,
    /** Counts the projects that have yet to write; a build without the count ignores it. */
    writers: (n: number) => ("setWriters" in calls ? calls.setWriters(n) : undefined),
    /** True when no more than the floor is left; a build without the floor says false. */
    reached: () => ("floorReached" in calls ? calls.floorReached() : false),
    maintain: async () => {
      await mod.produceRelease(names[0] ?? "p", ctx, carry.flags);
      await mod.produceOwnShares(names[0] ?? "p", ctx, carry);
    },
    setWait: (ms: number) => {
      waitMs = ms;
    },
    /** Ends the budget of the earlier steps: the reserve is held, the rows share is spent. */
    endBudget: () => {
      calls.holdBack(RESERVE);
      clock.advance(46_000);
      expect(calls.ended()).toBe(true);
    },
  };
}

async function groomRig() {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker([{ id: "s-back", name: "Backlog" }, ...STATES]);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  fake.put(
    "A-1",
    "Backlog",
    "card A-1",
    "Do it.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Check it.\n",
    {
      projectId: "P1",
      milestone: "M1",
      milestoneOrder: 1,
      rank: 1,
    },
  );
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
    tick: { ready_floor: 2 },
  };
  const calls = new TickCalls(clock);
  const state: { review: () => Promise<void> } = { review: async () => {} };
  const groom: GroomSeams = {
    review: async (card) => {
      await state.review();
      return {
        kind: "PASS",
        round: 1,
        findings: "",
        sha: sha256(fake.descriptions.get(card) ?? ""),
      };
    },
    classify: async () => ({ ok: true, twoGoals: false, goalQuestion: false }),
    write: async () => ({ ok: false, reason: "no writer" }),
    readFile: async () => null,
  };
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config,
    env: { K: "k", HOME: dir },
    tracker: calls.tracker(factory),
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
    groom,
    groomUnits: fakeUnits((d) => runGroomUnit(d, groom)),
    calls,
  };
  return {
    ctx,
    calls,
    clock,
    set review(fn: () => Promise<void>) {
      state.review = fn;
    },
    reached: () => ("floorReached" in calls ? calls.floorReached() : false),
    steps: () => store.eventsOfKind("groom.step").map((e) => e.data.step),
  };
}

describe("an own share keeps the reserve of the pass", () => {
  test("4 projects each get a tick.run, and no call runs into the held-back reserve", async () => {
    const names = ["p1", "p2", "p3", "p4"];
    const w = await rig(names);
    w.endBudget();
    w.writers(names.length);
    let low = Number.POSITIVE_INFINITY;
    // The outer command timeout: the pass that runs into the reserve is cancelled, and the
    // cancel stops every write after it.
    let cancelled = false;
    const append = w.store.appendEvent.bind(w.store);
    w.store.appendEvent = (...args: Parameters<typeof append>) => {
      if (cancelled) throw new Error("store.endPassReads: the stage was cancelled");
      return append(...args);
    };
    for (const name of names) {
      await w.drive(w.finish(name), () => {
        low = Math.min(low, w.calls.remainingMs());
        if (w.calls.remainingMs() < RESERVE) cancelled = true;
      });
      w.writers(names.length - 1 - names.indexOf(name));
    }
    expect(w.heads.length).toBeGreaterThan(0);
    expect(w.heads[0]).toBeDefined();
    expect(low).toBeGreaterThanOrEqual(RESERVE);
    expect(w.runs().sort()).toEqual(names);
  });

  test("the first project's step still starts after the budget has ended", async () => {
    const w = await rig(["p1", "p2", "p3", "p4"]);
    w.endBudget();
    w.writers(4);
    await w.drive(w.finish("p1"));
    expect(w.heads).toHaveLength(1);
    expect(w.calls.remainingMs()).toBeGreaterThanOrEqual(RESERVE + 3 * TICK_RUN_WRITE_MS);
  });

  test("with no more than the floor left, the step does not start and no error is written", async () => {
    const w = await rig(["p1"]);
    w.calls.holdBack(RESERVE);
    w.clock.advance(150_000 - RESERVE - 3 * TICK_RUN_WRITE_MS - 1);
    w.writers(3);
    expect(w.reached()).toBe(false);
    w.clock.advance(1);
    expect(w.reached()).toBe(true);
    await w.maintain();
    expect(w.heads).toHaveLength(0);
    expect(w.store.eventsOfKind("tick.error")).toEqual([]);
    const skips = w.store
      .eventsOfKind("tick.step-skipped")
      .filter((e) => e.data.step === "runStagingDeploys");
    expect(skips.map((e) => [e.data.project, e.data.reason])).toEqual([["p1", "reserve-floor"]]);
  });

  test("with the pass expired, the step does not start and the skip has its own reason", async () => {
    const w = await rig(["p1"]);
    w.calls.holdBack(RESERVE);
    w.clock.advance(150_000);
    expect(w.calls.expired()).toBe(true);
    await w.maintain();
    expect(w.heads).toHaveLength(0);
    const skips = w.store
      .eventsOfKind("tick.step-skipped")
      .filter((e) => e.data.step === "runStagingDeploys");
    expect(skips.map((e) => e.data.reason)).toEqual(["pass-expired"]);
    expect(w.store.eventsOfKind("tick.error")).toEqual([]);
  });

  test("with the budget ended and more than the floor left, the step runs", async () => {
    const w = await rig(["p1"]);
    w.endBudget();
    w.setWait(1_000);
    w.writers(1);
    await w.drive(w.maintain());
    expect(w.heads).toHaveLength(1);
  });

  test("finishLanded stops at the floor and finishes the card above it", async () => {
    const low = await rig(["p1"]);
    low.calls.holdBack(RESERVE);
    low.clock.advance(150_000 - RESERVE);
    expect(low.reached()).toBe(true);
    await finishLanded(low.ctx, low.clock, "p1");
    expect(low.store.eventsOfKind("card.finished")).toHaveLength(0);
    const high = await rig(["p1"]);
    high.endBudget();
    await finishLanded(high.ctx, high.clock, "p1");
    expect(high.store.eventsOfKind("card.finished")).toHaveLength(1);
  });

  test("groomPass stops at the floor: no step runs after the floor is reached", async () => {
    const w = await groomRig();
    w.calls.holdBack(RESERVE);
    w.clock.advance(150_000 - RESERVE - 5_000);
    expect(w.calls.ended()).toBe(true);
    expect(w.reached()).toBe(false);
    let reviewed = 0;
    // A review that takes 30 s on the virtual clock, as one call of the share.
    let spent = -1;
    let above = -1;
    w.review = async () => {
      reviewed++;
      const began = w.clock.now();
      above = w.calls.remainingMs() - RESERVE;
      try {
        await w.calls.call("review", () => new Promise<void>((r) => w.clock.timer(30_000, r)));
      } finally {
        spent = w.clock.now() - began;
      }
    };
    let low = Number.POSITIVE_INFINITY;
    let done = false;
    const run = quiet(w.ctx, () => groomPass(w.ctx, "p").catch(() => undefined)).finally(() => {
      done = true;
    });
    for (let turns = 0; !done; turns++) {
      for (let i = 0; i < 50; i++) await Promise.resolve();
      if (done) break;
      if (turns >= 200) throw new Error("the groom did not settle in 200 s of virtual time");
      w.clock.advance(1_000);
      low = Math.min(low, w.calls.remainingMs());
    }
    await run;
    expect(reviewed).toBe(1);
    // The call starts, uses the time above the floor, and is cancelled at the floor.
    expect(above).toBeGreaterThan(0);
    expect(spent).toBe(above);
    expect(w.steps()).not.toContain("move");
    // The share stops at the floor: the clock never passes the start of the reserve.
    expect(low).toBeGreaterThanOrEqual(RESERVE);
  });

  test("the groom share cannot use the floor", async () => {
    const w = await rig(["p1"]);
    w.calls.holdBack(RESERVE);
    w.writers(2);
    w.clock.advance(150_000 - RESERVE - 2 * TICK_RUN_WRITE_MS - 500);
    const seen: boolean[] = [];
    await w.calls.withOwnShare(30_000, 12, async () => {
      seen.push(w.calls.ended());
      w.clock.advance(500);
      seen.push(w.calls.ended());
    });
    expect(seen).toEqual([false, true]);
  });
});
