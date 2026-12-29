import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { err } from "../../../src/core/result.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import type { FlagWritten, TickCtx } from "../../../src/tick/pass.ts";
import { newTally, tickProject } from "../../../src/tick/pass.ts";
import * as cards from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

type Put = { milestone?: string; project?: string; order?: number };

async function rig(opts: { stuckMinutes?: number; current?: string } = {}) {
  const mod = await import("../../../src/tick/stuck.ts").catch(() => null);
  expect(mod?.stuckMilestone).toBeDefined();
  if (!mod) throw new Error("stuck module missing");
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const clock = new FakeClock(1_800_000_000_000);
  const fake = new FakeTracker(STATES);
  fake.projectList = [{ id: "pid", name: "p", url: "u" }];
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: {
      p: {
        repo: "/r",
        connection: "c",
        ...(opts.current === undefined ? {} : { current_milestone: opts.current }),
      },
    },
    // The ready-low wake is a different rule; it is off so the tells here stay the stuck rule's.
    tick: {
      ready_floor: 0,
      ...(opts.stuckMinutes === undefined ? {} : { stuck_after_minutes: opts.stuckMinutes }),
    },
  };
  let store: Store;
  const open = () => {
    const o = Store.open(path, clock);
    if (!o.ok) throw new Error(o.error.kind);
    store = o.value;
  };
  open();
  const told: string[] = [];
  const put = (id: string, state: string, o: Put = {}) =>
    fake.put(id, state, `card ${id}`, "", {
      milestone: o.milestone ?? "M3",
      milestoneOrder: o.order ?? 3,
      project: o.project ?? "p",
      projectId: "pid",
    });
  const session = (name: string, status: SessionRow["status"]) =>
    store.insertSession({
      session_id: `s-${name}-${status}`,
      name,
      role: name === "em" ? "em" : name.startsWith("tl") ? "tl" : "engineer",
      card_id: name.startsWith("eng:") ? name.slice(4) : null,
      project: name === "em" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: name,
      cwd: "/w",
      status,
      started_at: clock.now(),
    });
  session("tl:p", "running");
  const never = async (): Promise<never> => {
    throw new Error("the stuck rule makes no such call");
  };
  const ctx = (): TickCtx => ({
    config,
    env: { K: "k" },
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    tell: async (argv, before) => {
      before?.();
      told.push(String(argv[1]));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  const pass = async (reopen = false) => {
    if (reopen) {
      store.close();
      open();
    }
    return tickProject("p", ctx(), async (project, c) => {
      const flags: FlagWritten[] = [];
      await mod.stuckMilestone(c, project, flags);
      return flags;
    });
  };
  const rules = async () => {
    const mod = await import("../../../src/tick/rules.ts");
    const scan = async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" });
    const c = ctx();
    return tickProject("p", { ...c, seams: { ...c.seams, scan } }, mod.produceRules);
  };
  const advance = (min: number) => clock.advance(min * MIN);
  const kinds = (k: string) => store.eventsOfKind(k);
  return { rules, fake, put, session, pass, advance, kinds, told, store: () => store };
}

const basic = (r: Awaited<ReturnType<typeof rig>>) => {
  r.put("A-1", "Backlog");
  r.put("A-2", "In Progress");
};

describe("a stuck milestone", () => {
  test("flags at 60 minutes with both cards named, and tells tl:p once", async () => {
    const r = await rig();
    basic(r);
    await r.pass();
    expect(r.kinds("tick.stuck-seen")).toHaveLength(1);
    expect(r.kinds("tick.flag")).toHaveLength(0);
    r.advance(59);
    await r.pass(true);
    expect(r.kinds("tick.flag")).toHaveLength(0);
    r.advance(1);
    await r.pass(true);
    const flag = r.kinds("tick.flag")[0];
    expect(flag?.data.key).toBe(`stuck:p:${r.kinds("tick.stuck-seen")[0]?.id}`);
    const text = String(flag?.data.text);
    expect(text.startsWith('p milestone is stuck: "M3"')).toBe(true);
    expect(text).toContain("A-1 (Backlog)");
    expect(text).toContain("A-2 (In Progress, no Engineer)");
    expect(r.told).toEqual(["tl:p"]);
    for (let i = 0; i < 10; i++) {
      r.advance(5);
      await r.pass(true);
    }
    expect(r.told).toEqual(["tl:p"]);
  });

  test("a ready card or a running Engineer starts no spell", async () => {
    const r = await rig();
    basic(r);
    r.put("A-3", "Todo");
    await r.pass();
    r.advance(120);
    await r.pass();
    expect(r.kinds("tick.stuck-seen")).toHaveLength(0);
    expect(r.kinds("tick.flag")).toHaveLength(0);

    const q = await rig();
    basic(q);
    q.session("eng:A-2", "running");
    await q.pass();
    q.advance(120);
    await q.pass();
    expect(q.kinds("tick.stuck-seen")).toHaveLength(0);
  });

  test("the notice goes to em when em is up, once, across reopened stores", async () => {
    const r = await rig();
    basic(r);
    r.session("em", "running");
    await r.pass(true);
    r.advance(60);
    await r.pass(true);
    expect(r.told).toEqual(["em"]);
    for (let i = 0; i < 10; i++) {
      r.advance(5);
      await r.pass(true);
    }
    expect(r.told).toEqual(["em"]);
  });

  test("goes up to em then owner every 60 minutes, then stops", async () => {
    const r = await rig();
    basic(r);
    r.session("em", "gone");
    await r.pass();
    r.advance(60);
    await r.pass(true);
    expect(r.told).toEqual(["tl:p"]);
    r.session("em", "running");
    r.advance(59);
    await r.pass(true);
    expect(r.told).toEqual(["tl:p"]);
    r.advance(1);
    await r.pass(true);
    expect(r.told).toEqual(["tl:p", "em"]);
    r.advance(60);
    await r.pass(true);
    r.advance(240);
    await r.pass(true);
    expect(r.told).toEqual(["tl:p", "em", "owner"]);
  });

  test("moving or closing every card ends the spell; a reopened card starts a new one", async () => {
    const r = await rig();
    basic(r);
    await r.pass();
    r.advance(60);
    await r.pass();
    r.put("A-1", "Backlog", { milestone: "M4", order: 4 });
    r.put("A-2", "Canceled");
    r.put("A-5", "Todo", { milestone: "M4", order: 4 });
    r.advance(1);
    await r.pass();
    expect(r.kinds("tick.stuck-clear")).toHaveLength(1);
    expect(r.kinds("tick.flag")).toHaveLength(1);
    expect(r.told).toHaveLength(1);
    r.put("A-2", "Backlog");
    await r.pass();
    const seen = r.kinds("tick.stuck-seen");
    expect(seen).toHaveLength(2);
    r.advance(60);
    await r.pass();
    expect(r.kinds("tick.flag").at(-1)?.data.key).toBe(`stuck:p:${seen[1]?.id}`);
  });

  test("a card that became ready does not end the spell", async () => {
    const r = await rig();
    basic(r);
    await r.pass();
    r.advance(60);
    await r.pass();
    r.put("A-1", "Todo");
    r.session("em", "running");
    r.advance(60);
    await r.pass();
    expect(r.kinds("tick.stuck-clear")).toHaveLength(0);
    expect(r.told).toEqual(["tl:p", "em"]);
  });

  test("cards of another project or milestone are never in the set", async () => {
    const r = await rig({ current: "M3" });
    r.put("A-1", "Backlog", { project: "other" });
    r.put("A-2", "Backlog", { milestone: "M4", order: 4 });
    await r.pass();
    r.advance(120);
    await r.pass();
    expect(r.kinds("tick.stuck-seen")).toHaveLength(0);
  });

  test("stuck_after_minutes sets the wait of the flag and of the move up", async () => {
    const r = await rig({ stuckMinutes: 5 });
    basic(r);
    await r.pass();
    r.advance(5);
    await r.pass();
    expect(r.told).toEqual(["tl:p"]);
    r.session("em", "running");
    r.advance(5);
    await r.pass();
    expect(r.told).toEqual(["tl:p", "em"]);
  });

  test("the configured current milestone decides which cards count", async () => {
    const m3 = await rig({ current: "M4" });
    m3.put("A-1", "Backlog");
    m3.put("A-9", "Todo", { milestone: "M4", order: 4 });
    await m3.pass();
    expect(m3.kinds("tick.stuck-seen")).toHaveLength(0);
    const m4 = await rig({ current: "M4" });
    m4.put("A-1", "Backlog", { milestone: "M4", order: 4 });
    m4.put("A-9", "Todo");
    await m4.pass();
    expect(m4.kinds("tick.stuck-seen")).toHaveLength(1);
  });

  test("a spell on a milestone that is no longer current ends with its leftover still open", async () => {
    const r = await rig();
    r.put("A-1", "Backlog");
    await r.pass();
    expect(r.kinds("tick.stuck-seen")[0]?.data.milestone).toBe("M3");
    r.put("A-0", "Todo", { milestone: "M2", order: 2 });
    r.advance(60);
    await r.pass(true);
    expect(r.kinds("tick.stuck-clear")).toHaveLength(1);
    expect(r.kinds("tick.flag")).toHaveLength(0);
    expect(r.kinds("tick.notice")).toHaveLength(0);
  });
});

describe("through produceRules", () => {
  test("shares the active-card listing within a pass and refreshes it on the next pass", async () => {
    const r = await rig({ current: "M3" });
    basic(r);
    const listed = () =>
      r.fake.calls.filter(
        (call) =>
          call.op === "cardsInStates" &&
          call.stateIds.includes("s-done") &&
          call.updatedSince !== undefined,
      ).length;
    await r.rules();
    expect(listed()).toBe(1);
    r.put("A-3", "Todo");
    await r.rules();
    expect(listed()).toBe(2);
    expect(
      r
        .store()
        .listTrackerCards()
        .find((card) => card.linear_id === "A-3")?.title,
    ).toBe("card A-3");
  });

  test("a failed listing is retried by the next check", async () => {
    const r = await rig({ current: "M3" });
    basic(r);
    const original = r.fake.cardsInStates.bind(r.fake);
    let activeLists = 0;
    r.fake.cardsInStates = async (states, since) => {
      if (states.includes("s-done") && since !== undefined && ++activeLists === 1)
        return err({ kind: "request-failed", detail: "temporary failure" });
      return original(states, since);
    };
    await r.rules();
    expect(activeLists).toBe(2);
    expect(r.kinds("tick.stuck-seen")).toHaveLength(1);
  });

  test("a stuck M3 gives one notice to tl:p and holds the key in the run", async () => {
    const r = await rig();
    basic(r);
    await r.rules();
    r.advance(60);
    await r.rules();
    const notices = r.kinds("tick.notice");
    expect(notices).toHaveLength(1);
    expect(String(notices[0]?.data.text).startsWith("devd tick: p milestone is stuck:")).toBe(true);
    expect(r.told).toEqual(["tl:p"]);
    const key = `stuck:p:${r.kinds("tick.stuck-seen")[0]?.id}`;
    expect(r.kinds("tick.run").at(-1)?.data.flag_keys).toContain(key);
  });
});

describe("the role texts", () => {
  test("the reference doc and the EM text hold the rule, and tl.md points to it", () => {
    const read = (f: string) => readFileSync(join(import.meta.dir, "../../../roles", f), "utf8");
    const rule = read("tl-reference.md")
      .split("\n")
      .find((l) => l.includes("milestone is stuck:"));
    expect(rule).toBeDefined();
    expect(rule).toContain("start");
    expect(rule).toContain("devd card set-milestone");
    expect(rule).toContain("devd card move <id> canceled");
    // The EM gets the same choices in the notice itself, not from its role.
    expect(read("em.md")).not.toContain("milestone is stuck:");
    expect(read("tl.md")).toContain(
      "a stuck milestone, fewer Engineers than spawn accepts or a free slot, read roles/tl-reference.md",
    );
  });
});

describe("stuckLine", () => {
  test("is a known notice form and names the three commands", async () => {
    const lines = await import("../../../src/tick/lines.ts");
    const esc = await import("../../../src/tick/escalate.ts");
    expect(lines.stuckLine).toBeDefined();
    const text = lines.stuckLine("p", "M3", [{ id: "A-1", state: "Backlog", noEngineer: false }]);
    expect(esc.noticeText(text).startsWith("devd tick: p milestone is stuck:")).toBe(true);
    expect(text).toContain('devd card set-milestone <id> "<later milestone>" --project p');
    expect(text).toContain("devd card move <id> canceled --project p");
    expect(text).toContain('devd card comment <id> "<one-line reason>" --project p');
    expect(text).not.toContain("move <id> done");
  });
});

describe("the stuck check's current milestone", () => {
  const states: [string, { current?: string }, boolean, string | null][] = [
    ["a configured name", { current: "M2" }, false, "M2"],
    ["two open milestones", {}, true, "M5"],
    ["no milestone", {}, false, null],
  ];
  for (const [label, opts, withCards, want] of states) {
    test(`calls the exported resolver: ${label}`, async () => {
      const r = await rig(opts);
      if (withCards) {
        r.put("A-1", "Backlog", { milestone: "M5", order: 1 });
        r.put("A-2", "Backlog", { milestone: "M6", order: 2 });
      }
      expect(cards.resolveCurrentMilestone).toBeDefined();
      const spy = spyOn(cards, "resolveCurrentMilestone");
      try {
        await r.pass();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(await spy.mock.results[0]?.value).toEqual({ ok: true, value: want });
      } finally {
        spy.mockRestore();
      }
    });
  }
});
