/**
 * The TL wake's candidate list reads the tracker once per call: one `states`, one
 * `cardsInStates`, each tracker project's milestones at most once, and no single card. For
 * fixed tracker answers it names the same cards in the same order as the four-read version did.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { err, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { connectionOf, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { candidates, type WakeReads } from "../../../src/tick/tl-wake.ts";
import type {
  TrackerError,
  TrackerMilestone,
  TrackerState,
} from "../../../src/trackers/tracker.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { referenceCandidates } from "../../helpers/tl-wake-reference.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const ALL_STATES: TrackerState[] = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-ready", name: "Ready" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];
const P1 = { projectId: "pr1", milestone: "M1", milestoneOrder: 1 };
const P2 = { projectId: "pr2", milestone: "N1", milestoneOrder: 1 };

/** A fake whose milestone read fails for the named tracker projects only. */
class MilestoneFails extends FakeTracker {
  readonly failing = new Set<string>();
  override openMilestones(projectId: string): Promise<Result<TrackerMilestone[], TrackerError>> {
    if (this.failing.has(projectId)) {
      this.calls.push({ op: "openMilestones", projectId });
      return Promise.resolve(err({ kind: "request-failed", detail: "milestones down" }));
    }
    return super.openMilestones(projectId);
  }
}

function world(states: readonly TrackerState[] = ALL_STATES) {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: {
          ready: "Ready",
          in_progress: "In Progress",
          in_review: "In Review",
          done: "Done",
        },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 2, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new MilestoneFails(states);
  passReadyCards(store, fake, "Ready");
  const { factory } = fakeFactory({ c: fake });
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
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  let n = 0;
  /** A gone Engineer session of the card; `blocked` ends it as blocked. */
  const stopped = (card: string, at: number, blocked = false) => {
    const id = `s-${card}-${++n}`;
    store.insertSession({
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: at,
    });
    store.recordSessionExit(id, blocked ? "blocked" : null);
    if (blocked) store.appendEvent("card.blocked", { card, session: id, reason: "waits" });
  };
  /** A live Engineer session of the card: it holds the card. */
  const live = (card: string) => {
    store.insertSession({
      session_id: `live-${card}`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
  };
  return { ctx, fake, store, stopped, live };
}

type World = ReturnType<typeof world>;
type Picked = { card: string; host: string; resume: boolean; blocked?: boolean; groom?: boolean };
const shape = (picks: readonly Picked[] | null) =>
  picks === null
    ? null
    : picks.map((p) => ({
        card: p.card,
        host: p.host,
        resume: p.resume,
        blocked: p.blocked === true,
        groom: p.groom === true,
      }));

/** The current and the old candidate lists for the same tracker and store, and the current call's reads. */
async function both(w: World, free: readonly string[] = ["w1"]) {
  const open = connectionOf(w.ctx, "p");
  if (open === null) throw new Error("no connection");
  const reads: WakeReads = { base: 0, milestoneProjects: [] };
  const start = w.fake.calls.length;
  const cur = await candidates(w.ctx, open, free, "p", reads);
  const calls = w.fake.calls.slice(start);
  const ref = await referenceCandidates(w.ctx, open, free, "p");
  return { cur: shape(cur), ref: shape(ref), calls, reads };
}

const count = (calls: readonly { op: string }[], op: string) =>
  calls.filter((c) => c.op === op).length;

/** One `states`, one `cardsInStates`, no project's milestones twice, and no `card` call. */
function oneRead(r: Awaited<ReturnType<typeof both>>) {
  expect(count(r.calls, "states")).toBe(1);
  expect(count(r.calls, "cardsInStates")).toBe(1);
  const projects = r.calls.flatMap((c) => (c.op === "openMilestones" ? [c.projectId] : []));
  expect(new Set(projects).size).toBe(projects.length);
  expect(count(r.calls, "card")).toBe(0);
  expect(r.reads.base).toBe(2);
  expect(r.reads.milestoneProjects).toEqual(projects);
}

describe("one tracker read per candidate list", () => {
  test("a mixed board: same picks, one read, no card call", async () => {
    const w = world();
    w.fake.put("A-9", "Done", "dep");
    w.fake.put("A-1", "In Progress", "blocked", "", { blockedByCards: ["A-9"] });
    w.stopped("A-1", 2, true);
    w.fake.put("A-2", "In Review", "review");
    w.stopped("A-2", 3);
    w.fake.put("A-3", "In Progress", "progress");
    w.stopped("A-3", 4);
    w.fake.put("A-4", "Ready", "ready one", "", P1);
    w.fake.put("A-5", "Ready", "Release 1.2.3", "", P1);
    w.fake.put("A-6", "Ready", "pinned", "", P2);
    w.fake.put("A-7", "Ready", "held", "", P1);
    w.live("A-7");
    w.fake.put("A-8", "Ready", "waits", "", { ...P1, blockedByCards: ["A-10"] });
    w.fake.put("A-10", "Todo", "open dep");
    w.fake.put("A-11", "Backlog", "groom", "", P1);
    w.fake.put("A-12", "Backlog", "groom two", "", P2);
    w.store.replacePins("p", ["A-6"]);
    const r = await both(w);
    expect(r.cur).toEqual(r.ref);
    expect(r.cur?.map((p) => p.card)).toContain("A-1");
    expect(r.cur?.map((p) => p.card)).toContain("A-5");
    expect(r.cur?.map((p) => p.card)).not.toContain("A-8");
    expect(r.cur?.map((p) => p.card)).not.toContain("A-7");
    oneRead(r);
  });

  test("a stopped blocked card with its blockers done is named with no card call", async () => {
    const w = world();
    w.fake.put("A-9", "Done", "dep");
    w.fake.put("A-1", "In Review", "blocked", "", { blockedByCards: ["A-9"] });
    w.stopped("A-1", 2, true);
    const r = await both(w);
    expect(r.cur).toEqual(r.ref);
    expect(r.cur?.[0]).toMatchObject({ card: "A-1", blocked: true, resume: true });
    oneRead(r);
  });

  test("a team without todo", async () => {
    const w = world(ALL_STATES.filter((s) => s.name !== "Todo"));
    w.fake.put("A-1", "In Review", "review");
    w.stopped("A-1", 2);
    w.fake.put("A-2", "Ready", "ready", "", P1);
    w.fake.put("A-3", "Backlog", "groom", "", P1);
    const r = await both(w);
    expect(r.cur).toEqual(r.ref);
    expect(r.cur?.map((p) => p.card)).toEqual(["A-1", "A-2", "A-3"]);
    oneRead(r);
  });

  for (const missing of ["In Review", "Ready"])
    test(`a missing ${missing} state gives null, as before`, async () => {
      const w = world(ALL_STATES.filter((s) => s.name !== missing));
      w.fake.put("A-2", "In Progress", "progress");
      const r = await both(w);
      expect(r.cur).toBeNull();
      expect(r.ref).toBeNull();
      expect(count(r.calls, "cardsInStates")).toBe(0);
    });

  test("a missing backlog state gives the picks without backlog cards", async () => {
    const w = world(ALL_STATES.filter((s) => s.name !== "Backlog"));
    w.fake.put("A-2", "Ready", "ready", "", P1);
    const r = await both(w);
    expect(r.cur).toEqual(r.ref);
    expect(r.cur?.map((p) => p.card)).toEqual(["A-2"]);
    oneRead(r);
  });

  test("no free host: the backlog's milestones are not read", async () => {
    const w = world();
    w.fake.put("A-1", "In Review", "review");
    w.stopped("A-1", 2);
    w.fake.put("A-3", "Backlog", "groom", "", P2);
    const r = await both(w, []);
    expect(r.cur).toEqual(r.ref);
    expect(r.calls.some((c) => c.op === "openMilestones" && c.projectId === "pr2")).toBe(false);
    oneRead(r);
  });

  test("a failed ready milestone read gives null, as before", async () => {
    const w = world();
    w.fake.put("A-2", "Ready", "ready", "", P1);
    w.fake.failing.add("pr1");
    const r = await both(w);
    expect(r.cur).toBeNull();
    expect(r.ref).toBeNull();
  });

  test("a failed backlog-only milestone read gives the picks without backlog cards", async () => {
    const w = world();
    w.fake.put("A-1", "In Review", "review");
    w.stopped("A-1", 2);
    w.fake.put("A-2", "Ready", "ready", "", P1);
    w.fake.put("A-3", "Backlog", "groom", "", P2);
    w.fake.failing.add("pr2");
    const r = await both(w);
    expect(r.cur).toEqual(r.ref);
    expect(r.cur?.map((p) => p.card)).toEqual(["A-1", "A-2"]);
    oneRead(r);
  });

  test("a project in both the ready list and the backlog is read once", async () => {
    const w = world();
    w.fake.put("A-2", "Ready", "ready", "", P1);
    w.fake.put("A-3", "Backlog", "groom", "", P1);
    w.fake.put("A-4", "Backlog", "groom two", "", P2);
    const r = await both(w);
    expect(r.cur).toEqual(r.ref);
    expect(r.reads.milestoneProjects).toEqual(["pr1", "pr2"]);
    oneRead(r);
  });
});
