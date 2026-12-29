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
import { seedSpecState } from "../../helpers/spec-pass.ts";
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

describe("a step focus decides which cards the groom may pick", () => {
  test("a card of the step in another milestone is picked", async () => {
    const w = world("A-100", undefined, "M1");
    w.put("A-100");
    w.put("A-1", { parent: "A-100", milestone: "M9" });
    await w.pass();
    expect(w.picks().map((e) => e.data.card)).toEqual(["A-1"]);
  });

  test("a card of the step with no milestone is picked", async () => {
    const w = world("A-100", undefined, "M1");
    w.put("A-100");
    w.put("A-1", { parent: "A-100", milestone: null });
    await w.pass();
    expect(w.picks().map((e) => e.data.card)).toEqual(["A-1"]);
  });

  test("a card of the step with a hold is skipped; a failed review is corrected", async () => {
    const w = world("A-100", undefined, "M1");
    w.put("A-100");
    w.fake.put("A-1", "Backlog", "held", `## Hold\n\n${CARD}`, {
      parent: "A-100",
      projectId: "P1",
      project: "p",
      milestone: "M9",
      rank: 1,
    });
    w.put("A-2", { parent: "A-100", milestone: "M9" });
    w.store.addSpecReview({
      card_id: "A-2",
      round: 1,
      verdict: "FAIL",
      reply: "x",
      draft_sha256: sha256(CARD),
      draft: null,
    });
    seedSpecState(w.store, "A-2", "FAIL", CARD, "card A-2");
    await w.pass();
    expect(w.picks().map((e) => e.data.card)).toEqual(["A-2"]);
  });
});

describe("with no focus the milestone test stays", () => {
  test("a card outside the current milestone is skipped", async () => {
    const w = world(undefined, undefined, "M1");
    w.put("A-1", { milestone: "M9" });
    w.put("A-2", { milestone: null });
    await w.pass();
    expect(w.picks()).toEqual([]);
  });
});
