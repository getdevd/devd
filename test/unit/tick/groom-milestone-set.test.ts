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

function world(set: string[]) {
  const focus = undefined;
  const rank: RankKey[] | undefined = undefined;
  const milestone = undefined;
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
  fake.projectMilestones.set(
    "P1",
    ["Alpha", "Beta", "Gamma", "Delta"].map((name, i) => ({ id: `m${i}`, name, sortOrder: i })),
  );
  if (set.length > 0) store.replaceMilestoneSet("p", set);
  const pass = () => quiet(ctx, () => groomPass(ctx, "p"), "p");
  const picks = () => store.eventsOfKind("groom.step").filter((e) => e.data.step === "pick");
  const cardReads = () => fake.calls.filter((c) => c.op === "card").map((c) => c.id);
  return { ctx, store, fake, put, pass, picks, reviewed, cardReads };
}

const picked = async (set: string[], cards: [string, string][]): Promise<unknown[]> => {
  const w = world(set);
  for (const [id, milestone] of cards) w.put(id, { milestone });
  await w.pass();
  return w.picks().map((e) => e.data.card);
};

describe("a milestone set decides which cards the groom may pick", () => {
  test("a card in Beta is picked, and one in Gamma", async () => {
    expect(await picked(["Beta", "Gamma"], [["A-1", "Beta"]])).toEqual(["A-1"]);
    expect(await picked(["Beta", "Gamma"], [["A-1", "Gamma"]])).toEqual(["A-1"]);
  });

  test("the order of the set decides", async () => {
    const cards: [string, string][] = [
      ["A-1", "Gamma"],
      ["A-2", "Beta"],
    ];
    expect(await picked(["Beta", "Gamma"], cards)).toEqual(["A-2"]);
    expect(await picked(["Gamma", "Beta"], cards)).toEqual(["A-1"]);
  });

  test("a card in Alpha or Delta is not picked", async () => {
    expect(
      await picked(
        ["Beta", "Gamma"],
        [
          ["A-1", "Alpha"],
          ["A-2", "Delta"],
        ],
      ),
    ).toEqual([]);
  });

  test("with no set the card in Alpha is picked as before", async () => {
    expect(await picked([], [["A-1", "Alpha"]])).toEqual(["A-1"]);
  });
});
