/** The stall check reads and names a card by its key: the same number in another tracker never counts. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { type FlagWritten, newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { idleWork } from "../../../src/tick/stuck.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const A = "acme-ai_AGX-359";
const B = "lower-workspace_AGX-359";
const BARE = "AGX-359";
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];

beforeAll(() => setBareIdCompat(false));
afterAll(() => setBareIdCompat(true));

const conn = (workspace: string): Connection => ({
  kind: "linear",
  workspace,
  team: "AGX",
  api_key_env: "K",
  states: {
    ready: "Todo",
    in_progress: "In Progress",
    in_review: "In Review",
    done: "Done",
  },
});

/** Two projects, two trackers, one card AGX-359 in each: In Review in the first, Canceled in the second. */
function world() {
  const dir = tempDir();
  const clock = new FakeClock(START);
  const one = new FakeTracker(STATES);
  one.projectList = [{ id: "pid1", name: "p", url: "u" }];
  one.put(BARE, "In Review", "card", "", { project: "p", projectId: "pid1" });
  const two = new FakeTracker(STATES);
  two.projectList = [{ id: "pid2", name: "q", url: "u" }];
  two.put(BARE, "Canceled", "card", "", { project: "q", projectId: "pid2" });
  const { factory } = fakeFactory({ c1: one, c2: two });
  const config: Config = {
    connections: { c1: conn("acme-ai"), c2: conn("lower-workspace") },
    projects: {
      p: { repo: "/r", connection: "c1" },
      q: { repo: "/r", connection: "c2" },
    },
  };
  const o = Store.open(join(dir, "devd.db"), clock);
  if (!o.ok) throw new Error(o.error.kind);
  const store = o.value;
  store.setCardStage(A, "todo", "in_progress", "test");
  store.setCardStage(A, "in_progress", "in_review", "test");
  clock.advance(MIN);
  store.setCardStage(B, "todo", "in_progress", "test");
  store.setCardStage(B, "in_progress", "canceled", "test");
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config,
    env: { K: "k" },
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async (n = 1) => {
    for (let i = 0; i < n; i++)
      await tickProject("p", ctx, async (project, c) => {
        const flags: FlagWritten[] = [];
        await idleWork(c, project, flags);
        return flags;
      });
  };
  return { clock, store, pass };
}
type World = ReturnType<typeof world>;

const stalls = (w: World) => w.store.listBlockers({ all: true }).filter((b) => b.cause === "stall");
const open = (w: World) => stalls(w).filter((b) => b.state !== "closed");

const session = (w: World, card: string, project: string) => {
  w.store.insertSession({
    session_id: `s-${project}-${card}`,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project,
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: START,
  });
  w.store.restartProgress(`s-${project}-${card}`);
};
const park = (w: World, card: string, project: string) =>
  recordPark(w.store, { card, project, reason: "r", by: "t", until: null });
const need = (w: World, card: string, project: string) =>
  addOwnerNeed(w.store, { card, what: "key", env: null, machine: "hq", project, by: "t" });
const other = (w: World, card: string, project: string) =>
  openBlocker(w.store, {
    card,
    project,
    cause: "verifier-config-gap",
    detail: "d",
    remedy: { kind: "none" },
    check: { kind: "holder-answer" },
  });

describe("C1 the stall of one tracker's card survives the same number elsewhere", () => {
  test("one open stall blocker, for the full key and the first project", async () => {
    const w = world();
    await w.pass();
    w.clock.advance(61 * MIN);
    await w.pass(10);
    expect(stalls(w)).toHaveLength(1);
    const [b] = stalls(w);
    expect(b?.state).toBe("open");
    expect(b?.card).toBe(A);
    expect(b?.project).toBe("p");
  });
});

describe("C2 parks and old bare blockers", () => {
  test("a park under the key or under the bare id opens none", async () => {
    for (const card of [A, BARE]) {
      const w = world();
      park(w, card, "p");
      await w.pass();
      w.clock.advance(61 * MIN);
      await w.pass(10);
      expect(stalls(w)).toEqual([]);
    }
  });

  test("an open stall blocker under the bare id closes once and none opens under it", async () => {
    const w = world();
    const old = openBlocker(w.store, {
      card: BARE,
      project: "p",
      cause: "stall",
      detail: "d",
      remedy: { kind: "none" },
      check: { kind: "holder-answer" },
    }).blocker;
    await w.pass();
    expect(w.store.getBlocker(old.id)?.state).toBe("closed");
    w.clock.advance(61 * MIN);
    await w.pass(10);
    expect(stalls(w).filter((b) => b.card === BARE && b.id !== old.id)).toEqual([]);
  });
});

describe("a running Engineer stored under the bare id", () => {
  test("opens its stall under the key and never under the bare id", async () => {
    const w = world();
    w.store.insertSession({
      session_id: "s-bare",
      name: `eng:${BARE}`,
      role: "engineer",
      card_id: BARE,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: START,
    });
    w.store.restartProgress("s-bare");
    await w.pass();
    w.clock.advance(61 * MIN);
    await w.pass(10);
    expect(stalls(w).map((b) => b.card)).toEqual([A]);
  });
});

describe("C3 records of the other tracker's card do not count", () => {
  const records: Record<string, (w: World, card: string, project: string) => void> = {
    session,
    need,
    park,
    blocker: other,
  };

  test("the stall of the first card opens and stays open", async () => {
    const w = world();
    session(w, B, "q");
    need(w, B, "q");
    park(w, B, "q");
    other(w, B, "q");
    await w.pass();
    w.clock.advance(61 * MIN);
    w.store.restartProgress(`s-q-${B}`);
    await w.pass(10);
    expect(open(w).map((b) => b.card)).toEqual([A]);
  });

  for (const [name, put] of Object.entries(records))
    for (const card of [A, BARE])
      test(`a ${name} of the first card under ${card === A ? "its key" : "the bare id"} opens none`, async () => {
        const w = world();
        await w.pass();
        w.clock.advance(61 * MIN);
        put(w, card, "p");
        await w.pass(10);
        expect(open(w)).toEqual([]);
      });
});
