/** A ready card that gates a started card starts first; started cards start before other ready cards. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const B = "A-1";
const X = "A-2";
const S = "A-3";
const R = "A-4";

type Options = {
  /** Free slots after the session of X. */
  free: number;
  x?: "In Progress" | "Done" | "Todo";
  b?: "Todo" | "Backlog";
  withS?: boolean;
  link?: boolean;
  /** The ready card R: priority 1, above B. */
  withR?: boolean;
};

async function world(o: Options) {
  const dir = tempDir();
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: {
      slots: (o.x === undefined || o.x === "In Progress" ? 1 : 0) + o.free,
      ssh: { host: "h", user: "u", key: "/k" },
      repos: { p: ["/w1/p"] },
    },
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
    projects: { p: { repo: "/r/p", connection: "c" } },
    tick: { auto_spawn: true },
    machines,
    maxEngineers: 9,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "s-back", name: "Backlog", type: "backlog" },
    { id: "s-todo", name: "Todo", type: "unstarted" },
    { id: "s-progress", name: "In Progress", type: "started" },
    { id: "s-review", name: "In Review", type: "started" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  const xState = o.x ?? "In Progress";
  fake.put(X, xState, "X");
  fake.put(B, o.b ?? "Todo", "B", "", { priority: 0, createdAt: 50 });
  if (o.withS === true) fake.put(S, "In Progress", "S", "", { priority: 0, createdAt: 10 });
  if (o.withR !== false) fake.put(R, "Todo", "R", "", { priority: 1, createdAt: 1 });
  for (const id of [B, S, R]) specPass(store, id, "");
  if (o.link !== false) await fake.addBlocks(LinearId.parse(B), LinearId.parse(X));
  const spawned: string[] = [];
  const local = new StubRunner();
  const life: LifecycleDeps = {
    store,
    clock,
    runner: addLiveTl(store, ["p"], clock.now()),
    runnerFor: () => local,
    machines,
    maxEngineers: 9,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
  };
  const session = (card: string, id: string) =>
    insertOpen(store, {
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "w1",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: START,
    });
  if (xState === "In Progress") session(X, "00000000-0000-4000-8000-0000000000a1");
  let n = 0;
  const ctx: TickCtx = {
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
      spawn: async (argv: readonly string[]) => {
        const card = String(argv[3]);
        spawned.push(card);
        // The started Engineer holds its slot, as a real spawn leaves a running row.
        session(card, `00000000-0000-4000-8000-0000000001${String(++n).padStart(2, "0")}`);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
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
  return { store, ctx, spawned, fake };
}

async function pass(o: Options) {
  const w = await world(o);
  await produceRules("p", w.ctx);
  const result = {
    spawned: w.spawned,
    blockers: w.store.eventsOfKind("tick.blocker").map((e) => String(e.data.card)),
  };
  w.store.close();
  return result;
}

describe("start order of a tick pass", () => {
  test("one free slot: only the blocker starts", async () => {
    const got = await pass({ free: 1, withS: true });
    expect(got.spawned).toEqual([B]);
  });

  test("two free slots: the blocker, then the started card", async () => {
    expect((await pass({ free: 2, withS: true })).spawned).toEqual([B, S]);
  });

  test("three free slots: the blocker, the started card, then the ready card", async () => {
    expect((await pass({ free: 3, withS: true })).spawned).toEqual([B, S, R]);
  });

  test("with no started card the blocker still beats a priority 1 ready card", async () => {
    expect((await pass({ free: 1 })).spawned).toEqual([B]);
  });

  test("the blocker holds only while the card that needs it is started", async () => {
    expect((await pass({ free: 1, x: "Done" })).spawned).toEqual([R]);
    expect((await pass({ free: 1, x: "Todo" })).spawned).toEqual([R]);
  });

  test("with no relation the blocker has no precedence", async () => {
    expect((await pass({ free: 1, link: false })).spawned).toEqual([R]);
  });

  test("a Backlog blocker starts nothing and writes no tick.blocker row", async () => {
    const got = await pass({ free: 1, withS: true, b: "Backlog" });
    expect(got.spawned).toEqual([S]);
    expect(got.blockers).not.toContain(B);
  });

  test("a Todo blocker that waits for a slot gets no tick.blocker row", async () => {
    const got = await pass({ free: 0, withS: true });
    expect(got.spawned).toEqual([]);
    expect(got.blockers).not.toContain(B);
  });
});
