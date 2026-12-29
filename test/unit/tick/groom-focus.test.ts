import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, RankKey } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { groomPass } from "../../../src/tick/groom.ts";
import { type GroomReview, type GroomSeams, sha256 } from "../../../src/tick/groom-state.ts";
import { runGroomUnit } from "../../../src/tick/groom-unit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeUnits, quiet } from "../../helpers/groom-units.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
const CARD = [
  "## What",
  "",
  "Do the thing.",
  "",
  "## Decided",
  "",
  "D1 | scope: src | topic: when | reason: it runs on a tick.",
  "",
  "## Acceptance criteria",
  "",
  "C1 | kind: unit | assert: The thing is done.",
  "",
].join("\n");
const PASS: GroomReview = { kind: "PASS", round: 1, findings: "VERDICT: PASS", sha: "" };

function world(focus: string | undefined, rank?: RankKey[], milestone?: string) {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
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
        repo: "/r",
        connection: "c",
        ...(focus === undefined ? {} : { focus_epic: focus }),
        ...(milestone === undefined ? {} : { current_milestone: milestone }),
      },
    },
    machines: { hq: { slots: 4 } },
    tick: { ready_floor: 2 },
    ...(rank === undefined ? {} : { rank: { keys: rank } }),
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "id-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  const reviewed: string[] = [];
  const seams: GroomSeams = {
    review: async (card) => {
      reviewed.push(card);
      const text = fake.descriptions.get(card) ?? "";
      return { ...PASS, sha: sha256(text) };
    },
    classify: async () => ({ ok: true, twoGoals: false, goalQuestion: false }),
    write: async () => ({ ok: false, reason: "writer down" }),
    readFile: async () => null,
  };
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
    groom: seams,
    groomUnits: fakeUnits((d) => runGroomUnit(d, seams)),
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const put = (id: string, extra: Parameters<FakeTracker["put"]>[4] = {}) =>
    fake.put(id, "Backlog", `card ${id}`, CARD, {
      projectId: "P1",
      project: "p",
      milestone: "M1",
      milestoneOrder: 1,
      rank: 1,
      ...extra,
    });
  fake.projectMilestones.set("P1", [{ id: "m1", name: "M1", sortOrder: 1 }]);
  const pass = () => quiet(ctx, () => groomPass(ctx, "p"), "p");
  const picks = () => store.eventsOfKind("groom.step").filter((e) => e.data.step === "pick");
  const cardReads = () => fake.calls.filter((c) => c.op === "card").map((c) => c.id);
  return { ctx, store, fake, put, pass, picks, reviewed, cardReads };
}

describe("the groom reads the owner focus", () => {
  test("with a focus it picks only a child of the focus epic and records what it read", async () => {
    const w = world("A-100");
    w.put("A-100");
    w.put("A-1", { parent: "A-100", createdAt: 3 });
    w.put("A-2", { parent: "A-200", createdAt: 1 });
    w.put("A-3", { createdAt: 2 });
    await w.pass();
    const picks = w.picks();
    expect(picks.map((e) => e.data.card)).toEqual(["A-1"]);
    expect(picks[0]?.data.focus_epic).toBe("A-100");
    expect(picks[0]?.data.parent).toBe("A-100");
    expect(picks[0]?.data.sub_issues).toBe(false);
    expect(picks[0]?.data.project).toBe("p");
  });

  test("with no card of the focus it picks nothing and reads no card", async () => {
    const w = world("A-100");
    w.put("A-100");
    w.put("A-2", { parent: "A-200" });
    w.put("A-3");
    await w.pass();
    expect(w.picks()).toEqual([]);
    expect(w.reviewed).toEqual([]);
    expect(w.cardReads()).toEqual([]);
  });

  test("40 cards outside the focus use no read of the pass", async () => {
    const w = world("A-100");
    w.put("A-100");
    for (let i = 1; i <= 40; i++) w.put(`B-${i}`, { createdAt: i });
    w.put("A-1", { parent: "A-100", createdAt: 99 });
    await w.pass();
    expect(w.picks().map((e) => e.data.card)).toEqual(["A-1"]);
    expect(w.cardReads().filter((id) => id !== "A-1")).toEqual([]);
  });

  test("a milestone focus skips a card outside the current milestone by the same rule", async () => {
    const w = world(undefined, ["started"], "M1");
    w.put("A-1", { milestone: "M2", createdAt: 1 });
    w.put("A-2", { milestone: "M1", createdAt: 2 });
    await w.pass();
    expect(w.picks().map((e) => e.data.card)).toEqual(["A-2"]);
    expect(w.cardReads()).not.toContain("A-1");
  });
});

describe("the groom never picks a parent card", () => {
  test("with no focus a card with a sub-issue is skipped and the next card is picked", async () => {
    const w = world(undefined);
    w.put("A-1", { createdAt: 1 });
    w.put("A-2", { parent: "A-1", createdAt: 2 });
    w.put("A-3", { createdAt: 3 });
    await w.pass();
    expect(w.picks().map((e) => e.data.card)).toEqual(["A-2"]);
  });

  test("a backlog of only parent cards picks nothing", async () => {
    const w = world(undefined);
    w.put("A-1");
    w.fake.put("A-2", "Done", "child", CARD, { parent: "A-1", projectId: "P1" });
    await w.pass();
    expect(w.picks()).toEqual([]);
  });

  test("a failed read of the first card does not let a later eligible card be picked", async () => {
    const w = world(undefined);
    w.put("A-1", { createdAt: 1 });
    w.put("A-2", { createdAt: 2 });
    const read = w.fake.hasSubIssues.bind(w.fake);
    w.fake.hasSubIssues = async (id) =>
      id === "A-1" ? { ok: false, error: { kind: "request-failed", detail: "down" } } : read(id);
    await w.pass();
    expect(w.picks()).toEqual([]);
    w.fake.hasSubIssues = read;
    await w.pass();
    expect(w.picks().map((e) => e.data.card)).toEqual(["A-1"]);
  });

  test("a failed sub-issue read picks nothing in the pass; the next pass picks the card", async () => {
    const w = world(undefined);
    w.put("A-1");
    w.fake.failOps.add("hasSubIssues");
    await w.pass();
    expect(w.picks()).toEqual([]);
    w.fake.failOps.delete("hasSubIssues");
    await w.pass();
    expect(w.picks().map((e) => e.data.card)).toEqual(["A-1"]);
  });
});
