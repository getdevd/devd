import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { milestoneSetNotices } from "../../../src/tick/milestone-set.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { computeStall } from "../../../src/tick/stall.ts";
import {
  buildConnection,
  listBacklog,
  listCards,
  listOpenGraph,
  readOpenCards,
} from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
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

function rig() {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  fake.projectList = [{ id: "pid", name: "p", url: "u" }];
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
    tick: { ready_floor: 0 },
  };
  const put = (
    id: string,
    state: string,
    milestone: string | null,
    extra: { blockedByCards?: string[] } = {},
  ) =>
    fake.put(id, state, `card ${id}`, "", {
      ...(milestone === null ? {} : { milestone, milestoneOrder: 1 }),
      project: "p",
      projectId: "pid",
      ...extra,
    });
  const built = buildConnection(
    {},
    { name: "c", connection: CONN, project: "p" },
    { K: "key" },
    factory,
  );
  if (!built.ok) throw new Error(built.error.kind);
  const open = { ...built.value, project: "p", devdProject: "p" };
  const told: string[] = [];
  const runner = new StubRunner();
  const unitStops: string[] = [];
  const ctx = (): TickCtx => {
    const never = async (): Promise<never> => {
      throw new Error("not called");
    };
    return {
      config,
      env: { K: "k" },
      tracker: factory,
      store,
      unlocked: (body) => body(),
      lockLost: null,
      life: { store, clock, runner, lockDir: dir, rolesDir: dir },
      version: "0",
      seams: {
        scan: never,
        raiseCap: never,
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        worker: {
          live: never,
          stopUnit: async (alias, id) => {
            unitStops.push(`${alias} ${id}`);
            return ok({ result: "not-running", session_id: id });
          },
        },
      },
      tell: async (argv) => {
        told.push(String(argv[2]));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
  };
  const cache = { store, clock };
  const rules = async () => {
    const c = ctx();
    const scan = async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" });
    return tickProject("p", { ...c, seams: { ...c.seams, scan } }, produceRules);
  };
  return { fake, put, store, open, ctx, told, cache, rules, runner, clock, unitStops };
}

const ids = (r: { ok: boolean; value?: readonly { id: string }[] }) =>
  (r.value ?? []).map((c) => String(c.id));

describe("the working set narrows every automatic read", () => {
  test("outside and milestone-less cards are dropped; the set's order wins", async () => {
    const r = rig();
    r.put("A-1", "Todo", "M9 Later");
    r.put("A-2", "Todo", "M6.5 Next");
    r.put("A-3", "Todo", "M6.4 Now");
    r.put("A-4", "Todo", null);
    r.put("A-5", "Backlog", "M9 Later");
    r.put("A-6", "Backlog", "M6.5 Next");
    r.put("A-7", "Backlog", "M6.4 Now");
    r.put("A-8", "In Progress", "M9 Later");
    r.put("A-9", "In Progress", "M6.4 Now");
    expect(ids(await listCards(r.cache, r.open, true))).toHaveLength(4);
    r.store.replaceMilestoneSet("p", ["M6.4", "M6.5"]);
    expect(ids(await listCards(r.cache, r.open, true))).toEqual(["A-3", "A-2"]);
    expect(ids(await listBacklog(r.cache, r.open))).toEqual(["A-7", "A-6"]);
    const read = await readOpenCards(r.cache, r.open);
    if (!read.ok) throw new Error(read.error.kind);
    expect(ids(await read.value.ready())).toEqual(["A-3", "A-2"]);
    expect(ids(await read.value.backlog())).toEqual(["A-7", "A-6"]);
    // The dependency gate reads the whole graph, so outside cards stay in it.
    expect(read.value.graph.map((n) => String(n.id))).toContain("A-8");
    const graph = await listOpenGraph(r.store, r.open);
    if (!graph.ok) throw new Error(graph.error.kind);
    expect(graph.value.nodes.map((n) => String(n.id))).not.toContain("A-1");
  });

  test("the order follows the set, so moving a milestone first moves its cards first", async () => {
    const r = rig();
    r.put("A-2", "Todo", "M6.5 Next");
    r.put("A-3", "Todo", "M6.4 Now");
    r.store.replaceMilestoneSet("p", ["M6.5", "M6.4"]);
    expect(ids(await listCards(r.cache, r.open, true))).toEqual(["A-2", "A-3"]);
  });

  test("an empty set keeps every card", async () => {
    const r = rig();
    r.put("A-1", "Todo", "M9");
    r.put("A-4", "Todo", null);
    expect(ids(await listCards(r.cache, r.open, true)).sort()).toEqual(["A-1", "A-4"]);
  });

  test("the stall check does not read an outside card as an unknown blocker", async () => {
    const r = rig();
    r.put("A-1", "In Progress", "M9");
    r.put("A-2", "Todo", "M6.4", { blockedByCards: ["A-1"] });
    r.store.replaceMilestoneSet("p", ["M6.4"]);
    const stall = await computeStall(r.ctx(), "p", r.open);
    expect(stall).not.toBeNull();
    expect(JSON.stringify(stall?.blockers)).not.toContain("A-1");
  });
});

describe("work already started on an outside card is left alone", () => {
  test("a running Engineer, an In Review card and a second pass stop nothing", async () => {
    const r = rig();
    r.put("A-1", "In Progress", "M9");
    r.put("A-2", "In Review", "M9");
    r.put("A-3", "Todo", "M6.4");
    r.store.replaceMilestoneSet("p", ["M6.4"]);
    r.store.insertSession({
      session_id: "s-eng",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "eng:A-1",
      cwd: "/w",
      status: "running",
      started_at: r.clock.now(),
    });
    // A failed post-merge check waits on the In Review card, and a rerun of it is open.
    r.store.appendEvent("pmv.verdict", {
      card: "A-2",
      commit: "2".repeat(40),
      verdict: "FAIL",
      open: [1],
      repair: "Repair work: fix criterion 1.",
    });
    r.store.appendEvent("tick.pmv-rerun-wait", { card: "A-2", project: "p" });
    await r.rules();
    r.clock.advance(25 * 3_600_000);
    await r.rules();
    expect(r.runner.stops).toEqual([]);
    expect(r.unitStops).toEqual([]);
    expect(r.store.eventsOfKind("tick.error")).toEqual([]);
    // Started work stays tracked: the pmv stale check may still name the In Review card.
    expect(r.told.filter((t) => t.includes("A-1"))).toEqual([]);
  });
});

describe("the EM hears once", () => {
  test("a ready card blocked from outside, and an empty set milestone, one message each", async () => {
    const r = rig();
    r.put("A-1", "In Progress", "M9");
    r.put("A-2", "Todo", "M6.4", { blockedByCards: ["A-1"] });
    r.store.replaceMilestoneSet("p", ["M6.4", "M6.5"]);
    await milestoneSetNotices(r.ctx(), "p");
    expect(r.told).toHaveLength(2);
    expect(r.told.some((t) => t.includes("A-2") && t.includes("A-1"))).toBe(true);
    expect(r.told.some((t) => t.includes('"M6.5"'))).toBe(true);
    await milestoneSetNotices(r.ctx(), "p");
    expect(r.told).toHaveLength(2);
    // The whole rule set adds no second message for the same subjects.
    await r.rules();
    await r.rules();
    expect(r.told.filter((t) => t.includes('"M6.5"'))).toHaveLength(1);
    expect(r.told.filter((t) => t.includes("A-2") && t.includes("A-1"))).toHaveLength(1);
  });

  test("an empty set tells nothing", async () => {
    const r = rig();
    r.put("A-1", "In Progress", "M9");
    r.put("A-2", "Todo", "M6.4", { blockedByCards: ["A-1"] });
    await milestoneSetNotices(r.ctx(), "p");
    expect(r.told).toEqual([]);
  });
});
