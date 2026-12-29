import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { TICK_READS_PER_PASS, TickCalls } from "../../../src/tick/calls.ts";
import { groomPass } from "../../../src/tick/groom.ts";
import { type GroomSeams, sha256 } from "../../../src/tick/groom-state.ts";
import { runGroomUnit } from "../../../src/tick/groom-unit.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeUnits, quiet } from "../../helpers/groom-units.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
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
const TEXT = "Do it.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Check it.\n";

async function rig() {
  const mod = await import("../../../src/tick/rules.ts");
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  fake.put("A-1", "Backlog", "card A-1", TEXT, {
    projectId: "P1",
    milestone: "M1",
    milestoneOrder: 1,
    rank: 1,
  });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
    tick: { ready_floor: 2 },
  };
  const reviews: string[] = [];
  const script: { review: GroomSeams["review"] } = {
    review: async (card) => {
      reviews.push(card);
      return {
        kind: "PASS",
        round: 1,
        findings: "",
        sha: sha256(fake.descriptions.get(card) ?? ""),
      };
    },
  };
  const groom: GroomSeams = {
    review: async (card, project) => {
      const result = await script.review(card, project);
      // The real review stores its PASS on the text it read, which admission reads.
      if (result.kind === "PASS") specPass(store, card, fake.descriptions.get(card) ?? "");
      return result;
    },
    classify: async () => ({ ok: true, twoGoals: false, goalQuestion: false }),
    write: async () => ({ ok: false, reason: "no writer" }),
    readFile: async () => null,
  };
  const calls = new TickCalls(clock);
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config,
    env: { K: "k", HOME: dir },
    tracker: calls.tracker(factory),
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
    groom,
    groomUnits: fakeUnits((dir) => runGroomUnit(dir, groom)),
    calls,
  };
  const pass = () =>
    quiet(ctx, async () => {
      await tickProject("p", ctx, mod.produceRules);
    });
  const steps = () => store.eventsOfKind("groom.step").map((e) => e.data.step);
  /** Uses every read of the pass, as the steps before the groom do. */
  const useReads = async () => {
    for (let i = 0; i < TICK_READS_PER_PASS; i++)
      await calls.slow("tracker.card", `X-${i}`, "x", async () => 0);
  };
  return { ctx, store, fake, clock, calls, reviews, script, pass, steps, useReads };
}

beforeAll(() => setBareIdCompat(false));
afterAll(() => setBareIdCompat(true));

describe("a parked Backlog card is not groomed", () => {
  test("the walk skips a card parked under its key and grooms the next one", async () => {
    const w = await rig();
    w.fake.put("A-2", "Backlog", "card A-2", TEXT, {
      projectId: "P1",
      milestone: "M1",
      milestoneOrder: 1,
      rank: 2,
    });
    recordPark(w.store, {
      card: "w_A-1",
      project: "p",
      reason: "hold",
      by: "operator",
      until: null,
      role: "owner",
    });
    await quiet(w.ctx, () => groomPass(w.ctx, "p"));
    expect(w.reviews).toEqual(["w_A-2"]);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Backlog");
    const picked = w.store.eventsOfKind("groom.step").map((e) => e.data.card);
    expect(new Set(picked)).toEqual(new Set(["A-2"]));
    expect(w.store.eventsOfKind("card.moved").filter((e) => e.data.card === "A-1")).toEqual([]);
  });
});
