/** The milestone list of the store is the one milestone limit for starts. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { buildConnection, listCards, milestoneMatches } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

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

function rig(extra: { focus_epic?: string[] } = {}) {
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
    projects: {
      p: { repo: "/r", connection: "c", current_milestone: "M9", ...extra },
    },
    rank: { keys: ["started", "priority"] },
    tick: { auto_spawn: true },
    machines: { hq: { slots: 4 } },
  };
  const put = (id: string, milestone: string | null, parent?: string) =>
    fake.put(id, "Todo", `card ${id}`, "", {
      ...(milestone === null ? {} : { milestone, milestoneOrder: 1 }),
      project: "p",
      projectId: "pid",
      ...(parent === undefined ? {} : { parent }),
    });
  const built = buildConnection(
    config,
    { name: "c", connection: CONN, project: "p", devdProject: "p", currentMilestone: "M9" },
    { K: "key" },
    factory,
  );
  if (!built.ok) throw new Error(built.error.kind);
  const open = {
    ...built.value,
    rankKeys: config.rank?.keys ?? [],
    ...(extra.focus_epic === undefined ? {} : { focusEpics: extra.focus_epic }),
  };
  const spawned: string[] = [];
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock, runner: addLiveTl(store, ["p"], clock.now()) },
    boxCounts: new Map(),
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    seams: {
      worker: {
        live: async () =>
          ok({
            result: "ok",
            sessions: [],
            foreign: [],
            load1: 0,
            cores: 1,
            box: { n: 0, cap: 4 },
          }),
        stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
      },
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  return { store, put, open, ctx, spawned, cache: { store, clock }, fake };
}

const ids = async (r: ReturnType<typeof rig>) => {
  const list = await listCards(r.cache, r.open, true);
  if (!list.ok) throw new Error(list.error.kind);
  return list.value.map((c) => String(c.id));
};

describe("the milestone list limits the ready cards", () => {
  test("a list of M6.5 holds the M6.5 card, not the config milestone M9", async () => {
    const r = rig();
    r.put("A-1", "M9");
    r.put("A-2", "M6.5");
    r.put("A-3", null);
    r.store.replaceMilestoneSet("p", ["M6.5"]);
    expect(await ids(r)).toEqual(["A-2"]);
  });

  test("a list of two orders the cards by it", async () => {
    const r = rig();
    r.put("A-1", "M9");
    r.put("A-2", "M6.5");
    r.store.replaceMilestoneSet("p", ["M9", "M6.5"]);
    expect(await ids(r)).toEqual(["A-1", "A-2"]);
  });

  test("an emptied list holds every card", async () => {
    const r = rig();
    r.put("A-1", "M9");
    r.put("A-2", "M6.5");
    r.store.replaceMilestoneSet("p", ["M6.5"]);
    r.store.replaceMilestoneSet("p", []);
    expect((await ids(r)).sort()).toEqual(["A-1", "A-2"]);
  });

  test("a list item matches a milestone name as milestoneMatches does", async () => {
    const r = rig();
    r.put("A-1", "M6.5: Dec 2026");
    r.put("A-2", "M6.5. Dec 2026");
    r.put("A-3", "M6.50");
    r.store.replaceMilestoneSet("p", ["M6.5"]);
    const names = ["M6.5: Dec 2026", "M6.5. Dec 2026", "M6.50"];
    const want = names.flatMap((n, i) => (milestoneMatches(n, "M6.5") ? [`A-${i + 1}`] : []));
    expect((await ids(r)).sort()).toEqual(want);
    expect(want).toEqual(["A-2"]);
  });

  test("with focus_epic the milestone list drops no child of the step", async () => {
    const r = rig({ focus_epic: ["A-10"] });
    r.put("A-10", "M9");
    r.put("A-11", "M9", "A-10");
    r.store.replaceMilestoneSet("p", ["M6.5"]);
    expect(await ids(r)).toEqual(["A-11"]);
  });
});

describe("a card outside the list gets one recorded reason", () => {
  test("two passes leave one tick.not-started with the reason milestone and start nothing", async () => {
    const r = rig();
    r.put("A-1", "M9");
    seedSpecState(r.store, "A-1", "PASS");
    r.store.replaceMilestoneSet("p", ["M6.5"]);
    await fillSlots(r.ctx, "p");
    await fillSlots(r.ctx, "p");
    const notes = r.store.eventsOfKind("tick.not-started").filter((e) => e.data.card === "A-1");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.data.reason).toBe("milestone");
    expect(r.spawned).toEqual([]);
  });
});
