import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import type { FlagWritten, TickCtx } from "../../../src/tick/pass.ts";
import { newTally, tickProject } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

const MIN = 60_000;
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-qa", name: "In QA" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
  { id: "s-duplicate", name: "Duplicate", type: "duplicate" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

type Put = {
  order?: number;
  milestone?: string | null;
  project?: string;
  blockers?: string[];
  done?: string[];
};

async function rig() {
  const mod = await import("../../../src/tick/stuck.ts").catch(() => null);
  expect(mod?.idleWork).toBeDefined();
  if (!mod?.idleWork) throw new Error("idleWork missing");
  const idleWork = mod.idleWork;
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const clock = new FakeClock(1_800_000_000_000);
  const fake = new FakeTracker(STATES);
  fake.projectList = [{ id: "pid", name: "p", url: "u" }];
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const o = Store.open(path, clock);
  if (!o.ok) throw new Error(o.error.kind);
  const store = o.value;
  const sent: { to: string; text: string }[] = [];
  const put = (id: string, state: string, p: Put = {}) => {
    if (state === "Todo") {
      store.addSpecReview({
        card_id: id,
        round: 1,
        verdict: "PASS",
        reply: "",
        draft_sha256: "0".repeat(64),
        draft: null,
      });
      seedSpecState(store, id, "PASS", "", `card ${id}`);
    }
    return fake.put(id, state, `card ${id}`, "", {
      milestone: p.milestone === undefined ? "M4" : p.milestone,
      milestoneOrder: p.milestone === null ? null : (p.order ?? 4),
      project: p.project ?? "p",
      projectId: "pid",
      blockedBy: [
        ...(p.blockers ?? []).map((b) => ({ id: LinearId.parse(b), done: false })),
        ...(p.done ?? []).map((b) => ({ id: LinearId.parse(b), done: true })),
      ],
    });
  };
  const session = (name: string, status: SessionRow["status"], project = "p") =>
    store.insertSession({
      session_id: `s-${name}-${project}-${status}`,
      name,
      role: name === "em" ? "em" : name.startsWith("tl") ? "tl" : "engineer",
      card_id: name.startsWith("eng:") ? name.slice(4) : null,
      project: name === "em" ? null : project,
      machine: "hq",
      runtime: "fake",
      handle: name,
      cwd: "/w",
      status,
      started_at: clock.now(),
    });
  const never = async (): Promise<never> => {
    throw new Error("the idle-work rule makes no such call");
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
      sent.push({ to: String(argv[1]), text: String(argv[2]) });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  const handed: FlagWritten[] = [];
  const pass = () =>
    tickProject("p", ctx(), async (project, c) => {
      const flags: FlagWritten[] = [];
      await idleWork(c, project, flags);
      handed.push(...flags);
      return flags;
    });
  const advance = (min: number) => clock.advance(min * MIN);
  const flags = () => store.eventsOfKind("tick.flag");
  const settle = async (min = 60) => {
    await pass();
    advance(min);
    await pass();
  };
  return { put, session, pass, advance, flags, settle, sent, store, fake, handed };
}

const base = (r: Awaited<ReturnType<typeof rig>>) => {
  r.session("tl:p", "running");
  r.put("A-9", "Backlog", { milestone: null });
  r.put("A-1", "Todo", { blockers: ["A-9"] });
};

describe("idle work", () => {
  test("a Todo card in M4 behind a milestone-less Backlog blocker is flagged once after the timeout", async () => {
    const r = await rig();
    base(r);
    await r.settle();
    expect(r.flags()).toHaveLength(1);
    const text = String(r.flags()[0]?.data.text);
    expect(text).toContain("A-1");
    expect(text).toContain("A-9");
  });

  test("a card in a state outside the devd states is found too", async () => {
    const r = await rig();
    r.session("tl:p", "running");
    r.put("A-9", "Backlog", { milestone: null });
    r.put("A-3", "In QA", { blockers: ["A-9"] });
    await r.settle();
    expect(String(r.flags()[0]?.data.text)).toContain("A-9 (review:");
    expect(String(r.flags()[0]?.data.text)).toContain("blocks A-3");
  });

  test("no flag before the timeout, one flag at it", async () => {
    const r = await rig();
    base(r);
    await r.pass();
    r.advance(59);
    await r.pass();
    expect(r.flags()).toHaveLength(0);
    r.advance(1);
    await r.pass();
    expect(r.flags()).toHaveLength(1);
  });

  test("no flag when an Engineer of the project runs", async () => {
    const r = await rig();
    base(r);
    r.session("eng:A-5", "running");
    await r.settle();
    expect(r.flags()).toHaveLength(0);
  });

  test("an Engineer of another project does not stop the flag", async () => {
    const r = await rig();
    base(r);
    r.session("eng:B-5", "running", "other");
    await r.settle();
    expect(r.flags()).toHaveLength(1);
  });

  test("no flag when the only TL belongs to another project, or none is up", async () => {
    const r = await rig();
    r.session("tl:other", "running", "other");
    r.put("A-9", "Backlog", { milestone: null });
    r.put("A-1", "Todo", { blockers: ["A-9"] });
    await r.settle();
    expect(r.flags()).toHaveLength(0);

    const q = await rig();
    q.session("tl:p", "gone");
    q.put("A-9", "Backlog", { milestone: null });
    q.put("A-1", "Todo", { blockers: ["A-9"] });
    await q.settle();
    expect(q.flags()).toHaveLength(0);
  });

  test("a canceled card, a Done blocker and a Backlog card start no spell", async () => {
    const r = await rig();
    r.session("tl:p", "running");
    r.put("A-9", "Backlog", { milestone: null });
    r.put("A-2", "Canceled", { blockers: ["A-9"] });
    r.put("A-3", "Todo", { done: ["A-8"] });
    r.put("A-4", "Backlog", { blockers: ["A-9"] });
    await r.settle();
    expect(r.flags()).toHaveLength(0);
    expect(r.store.eventsOfKind("tick.idle-seen")).toHaveLength(0);
  });

  test("a parked card in Duplicate, a state typed duplicate, is not idle work; in progress it is", async () => {
    const park = (r: Awaited<ReturnType<typeof rig>>) =>
      r.store.appendEvent("card.parked", {
        card: "A-5",
        project: "p",
        reason: "waits for a result",
        by: "operator",
        until: null,
      });
    const r = await rig();
    r.session("tl:p", "running");
    r.put("A-5", "Duplicate");
    park(r);
    await r.settle();
    expect(r.flags()).toHaveLength(0);
    expect(r.store.eventsOfKind("tick.idle-seen")).toHaveLength(0);
    const q = await rig();
    q.session("tl:p", "running");
    q.put("A-5", "In Progress");
    park(q);
    await q.settle();
    expect(q.flags()).toHaveLength(1);
    expect(String(q.flags()[0]?.data.text)).toContain("idle work: A-5 (park:");
  });

  test("the levels are em and owner with em up, tl em owner without", async () => {
    const r = await rig();
    base(r);
    r.session("em", "running");
    await r.settle();
    expect(r.sent.map((m) => m.to)).toEqual(["em"]);
    expect(r.handed.map((f) => f.levels)).toEqual([["em", "owner"]]);

    const q = await rig();
    base(q);
    q.session("em", "gone");
    await q.settle();
    expect(q.sent.map((m) => m.to)).toEqual(["tl:p"]);
    expect(q.handed.map((f) => f.levels)).toEqual([["tl", "em", "owner"]]);
    q.advance(60);
    await q.pass();
    // The second owner line is the `em is down` report for the skipped em level.
    expect(q.sent.map((m) => m.to)).toEqual(["tl:p", "owner", "owner"]);
    expect(q.sent.some((m) => m.text.includes("has idle work:") && m.to === "owner")).toBe(true);
  });

  test("the line names each card with all its blockers; one flag per spell, a new spell flags again", async () => {
    const r = await rig();
    r.session("tl:p", "running");
    r.put("A-9", "Backlog", { milestone: null });
    r.put("A-8", "Backlog", { milestone: null });
    r.put("A-1", "In Progress", { blockers: ["A-9", "A-8"] });
    r.put("A-2", "Todo", { blockers: ["A-9"] });
    r.session("em", "running");
    await r.settle();
    const line =
      "devd tick: p has idle work: A-9 (review: spec review of A-9; clears when A-9 gets a passed spec review); blocks A-1, A-2; A-8 (review: spec review of A-8; clears when A-8 gets a passed spec review); blocks A-1. " +
      "No Engineer runs and a slot is free. Clear each condition; devd lifts nothing by itself.";
    // The notice names a card at level em, so it also carries the steps for such a notice.
    expect(r.sent.map((m) => m.to)).toEqual(["em"]);
    expect(r.sent[0]?.text.startsWith(line)).toBe(true);
    r.advance(5);
    await r.pass();
    expect(r.flags()).toHaveLength(1);

    r.put("A-1", "Done");
    r.put("A-2", "Done");
    await r.pass();
    expect(r.store.eventsOfKind("tick.idle-clear")).toHaveLength(1);
    r.put("A-2", "Todo", { blockers: ["A-9"] });
    await r.settle();
    expect(r.flags()).toHaveLength(2);
    expect(r.flags()[0]?.data.key).not.toBe(r.flags()[1]?.data.key);
  });

  test("a card with no milestone and one in the third open milestone are found; another project's is not", async () => {
    const r = await rig();
    r.session("tl:p", "running");
    r.put("A-9", "Backlog", { milestone: null });
    r.put("A-1", "Todo", { milestone: null, blockers: ["A-9"] });
    r.put("A-5", "Todo", { milestone: "M1", order: 1 });
    r.put("A-6", "Todo", { milestone: "M2", order: 2 });
    r.put("A-2", "Todo", { milestone: "M6", order: 3, blockers: ["A-9"] });
    const open = await r.fake.openMilestones("pid");
    expect(open.ok && open.value.map((m) => m.name)).toEqual(["M1", "M2", "M6"]);
    r.put("B-1", "Todo", { project: "other", blockers: ["A-9"] });
    await r.settle();
    const text = String(r.flags()[0]?.data.text);
    expect(text).toContain("blocks A-1, A-2");
    expect(text).not.toContain("B-1");
  });
});
