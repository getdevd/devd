import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CardStage } from "../../../src/core/card-stage.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { buildOwnerDigest } from "../../../src/tick/em-digest.ts";
import { landedNoVerifier } from "../../../src/tick/landed-stuck.ts";
import { type FlagWritten, newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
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

async function rig(state: string) {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const o = Store.open(join(dir, "devd.db"), clock);
  if (!o.ok) throw new Error(o.error.kind);
  const store = o.value;
  fake.put("A-1", state, "card A-1", "", {});
  // The rule reads the card's own stage that the tracker state stands for.
  const stages: Record<string, CardStage> = {
    Todo: "todo",
    "In Progress": "in_progress",
    "In Review": "in_review",
    Done: "done",
  };
  store.setCardStage("A-1", "todo", stages[state] ?? "todo", "seed", { connection: "c" });
  store.appendEvent("card.landed", { card: "A-1", connection: "c", commit: "abc" });
  clock.advance(31 * 60_000);
  const sent: string[] = [];
  const never = async (): Promise<never> => {
    throw new Error("the rule makes no such call");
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
    tell: async (argv, before) => {
      before?.();
      sent.push(String(argv[2]));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async () => {
    const flags: FlagWritten[] = [];
    await landedNoVerifier(ctx, "p", flags);
    return flags.length;
  };
  const flagged = () =>
    store
      .eventsOfKind("tick.flag")
      .filter((f) => String(f.data.key).startsWith("landed-no-verifier:"));
  return { fake, store, config, pass, flagged, sent, now: () => clock.now() };
}

describe("the landed-no-verifier rule reads the card's own stage", () => {
  for (const state of ["Done", "In Review"])
    test(`writes no flag for a card in ${state}`, async () => {
      const r = await rig(state);
      expect(await r.pass()).toBe(0);
      expect(r.flagged()).toHaveLength(0);
      expect(r.sent).toHaveLength(0);
    });

  for (const state of ["Todo", "In Progress"])
    test(`flags a card in ${state}`, async () => {
      const r = await rig(state);
      expect(await r.pass()).toBe(1);
      expect(r.flagged()).toHaveLength(1);
    });

  test("a failed tracker read changes nothing: a Done card stays unflagged", async () => {
    const r = await rig("Done");
    r.fake.failOps.add("cardsInStates");
    r.fake.failOps.add("card");
    expect(await r.pass()).toBe(0);
    expect(r.flagged()).toHaveLength(0);
  });

  test("the digest drops a flagged landing once the card is Done or In Review", async () => {
    const r = await rig("Todo");
    await r.pass();
    const stuck = () =>
      buildOwnerDigest(r.store, r.config, {}, r.now(), { write: false }).stuck.em.map((s) =>
        s.includes("A-1") ? "A-1" : s,
      );
    expect(stuck()).toEqual(["A-1"]);
    const stage = () => r.store.cardStage("A-1");
    const nexts: CardStage[] = ["done", "in_review"];
    for (const next of nexts) {
      r.store.setCardStage("A-1", stage(), next, "test", { connection: "c" });
      await r.pass();
      expect(stuck()).toEqual([]);
      r.store.setCardStage("A-1", stage(), "todo", "test", { connection: "c" });
      await r.pass();
      expect(stuck()).toEqual(["A-1"]);
    }
  });
});
