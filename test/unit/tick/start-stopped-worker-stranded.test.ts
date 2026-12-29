/** A started card with no Engineer wakes one stopped worker, as a ready card does. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { recordCheck } from "../../../src/tick/cause-backoff.ts";
import { placementSeen, type SlotCtx } from "../../../src/tick/finish.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceStarts } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passTodoCards, specPass } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const provider: NonNullable<Config["machines"]>[string]["provider"] = {
  kind: "gce",
  project: "g",
  zone: "z",
  instance: "i",
  account: "a",
};
const ssh = { host: "h", user: "u", key: "/k" };

type Opts = {
  /** Power state of each worker; a worker not listed has no record, so it counts as running. */
  readonly power: Record<string, "running" | "stopped" | "stopping">;
  readonly noEngineers?: readonly string[];
  readonly parked?: boolean;
  /** A card that waits on another open card. */
  readonly waits?: boolean;
  readonly intent?: string;
  /** The card has no spec PASS. */
  readonly noSpec?: boolean;
  /** The text of the card. */
  readonly text?: string;
  /** The tracker project of the config and the project the card sits in. */
  readonly membership?: { readonly config: string; readonly card: string };
  /** The card's placement is in backoff. */
  readonly backoff?: boolean;
  /** The card has an Engineer row. */
  readonly engineer?: boolean;
  /** The project has a focus epic that does not hold the card. */
  readonly outsideFocus?: boolean;
  /** The card has a landing. */
  readonly landed?: boolean;
};

/** The In Progress card A-1 with the spec PASS, the park and the blockers that the options ask for. */
function putCard(fake: FakeTracker, store: Store, o: Opts): void {
  fake.put("A-1", "In Progress", "card A-1", o.text ?? "", {
    ...(o.membership === undefined
      ? {}
      : {
          projectId: `pid-${o.membership.card}`,
          projectName: o.membership.card,
          project: o.membership.card,
        }),
    ...(o.outsideFocus === true ? { parent: "A-99" } : {}),
    ...(o.waits ? { blockedBy: [{ id: LinearId.parse("A-2"), done: false }] } : {}),
  });
  if (o.noSpec !== true) specPass(store, "A-1", o.text ?? "", "card A-1");
  if (o.parked)
    recordPark(store, { card: "A-1", project: "p", reason: "r", by: "em", until: null });
}

async function scene(o: Opts) {
  const dir = tempDir();
  const machines: NonNullable<Config["machines"]> = { hq: { slots: 4 } };
  for (const alias of Object.keys(o.power))
    machines[alias] = {
      slots: 3,
      ssh,
      provider,
      repos: { p: ["/r/p"] },
      ...(o.noEngineers?.includes(alias) ? { engineers: false } : {}),
    };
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
    projects: {
      p: {
        repo: "/r/p",
        connection: "c",
        ...(o.membership === undefined ? {} : { tracker_project: o.membership.config }),
        ...(o.outsideFocus === true ? { focus_epic: ["A-98"] } : {}),
      },
    },
    tick: { auto_spawn: true },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (const [machine, state] of Object.entries(o.power))
    store.setMachinePower({ machine, state, changed_at: START, idle_polls: 0, idle_since: null });
  if (o.intent !== undefined) store.addSpawnIntent("i1", o.intent, 60_000);
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  if (o.noSpec !== true) passTodoCards(fake, (f) => f(store));
  putCard(fake, store, o);
  const started: string[] = [];
  const local = new StubRunner();
  const life: LifecycleDeps = {
    store,
    clock,
    runner: local,
    runnerFor: () => local,
    machines,
    maxEngineers: 4,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async (alias) => {
      started.push(alias);
      return ok(undefined);
    },
  };
  const ctx: TickCtx & SlotCtx = {
    config,
    tracker: fakeFactory({ c: fake }).factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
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
  };
  ctx.boxCounts = new Map();
  Object.assign(ctx, {
    preflightSeams: { platform: "linux", launch: () => true, active: () => true },
  });
  if (o.backoff === true) recordCheck(store, "A-1", "no-fit", START, placementSeen(ctx, "A-1"));
  seedHistory(store, o);
  return { store, ctx, started };
}

/** The landing and the Engineer row of the card, when the options ask for them. */
function seedHistory(store: Store, o: Opts): void {
  if (o.landed === true) {
    store.appendEvent("card.landed", { card: "A-1", connection: "c" });
    store.recordLanding(CardId.parse("A-1"), "c1".padEnd(40, "0"));
  }
  if (o.engineer === true)
    store.insertSession({
      session_id: "e1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "e1",
      cwd: "/unused",
      status: "running",
      started_at: START,
      secret_hash: "a".repeat(64),
    });
}

describe("a started card with no Engineer wakes a stopped worker", () => {
  test("one stopped worker, one In Progress card: one wake", async () => {
    const w = await scene({ power: { w1: "stopped" } });
    await produceStarts("p", w.ctx);
    expect(w.started).toEqual(["w1"]);
    expect(w.store.eventsOfKind("machine.woken").map((e) => e.data)).toEqual([
      { machine: "w1", project: "p" },
    ]);
    w.store.close();
  });

  const cases: [string, Opts][] = [
    ["outside the focus steps", { power: { w1: "stopped" }, outsideFocus: true }],
    ["parked", { power: { w1: "stopped" }, parked: true }],
    ["with a landing", { power: { w1: "stopped" }, landed: true }],
    ["with a live Engineer", { power: { w1: "stopped" }, engineer: true }],
    ["a start in flight (spawn intent)", { power: { w1: "stopped", w2: "stopped" }, intent: "w2" }],
    ["a stopping worker", { power: { w1: "stopped", w2: "stopping" } }],
    ["no spec PASS", { power: { w1: "stopped" }, noSpec: true }],
  ];
  for (const [name, o] of cases)
    test(`${name}: no wake`, async () => {
      const w = await scene(o);
      await produceStarts("p", w.ctx);
      expect(w.started).toEqual([]);
      w.store.close();
    });
});
