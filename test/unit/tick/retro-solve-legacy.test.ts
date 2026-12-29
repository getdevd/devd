import { expect, test } from "bun:test";
import { runPeriod } from "../../../src/cli/retro-solve.ts";
import { activeClaim } from "../../../src/poll/retro-solve-claim.ts";
import { startSolveChildren } from "../../../src/poll/retro-solve-start.ts";
import { type RetroDeps, retroStep } from "../../../src/tick/retro.ts";
import { configOf, PERIOD, world } from "../../helpers/retro-solve-world.ts";

const LEGACY = [
  "retro.problem",
  "retro.proposal",
  "retro.review",
  "retro.solver-start",
  "retro.card",
  "retro.filed-p1",
];

test("legacy solver and gate work stays unchanged; the only tracker write is the new card", async () => {
  const w = world();
  // Both forms of pending legacy work: a problem with no solver, and a proposal with no review.
  const problem = w.store.appendEvent("retro.problem", {
    period: PERIOD,
    measure: "m",
    name: "a measure",
    value: 9,
    threshold: 1,
    direction: "upper",
    end: PERIOD,
    evidence: [],
  });
  w.store.appendEvent("retro.problem", {
    period: PERIOD,
    measure: "n",
    name: "another measure",
    value: 9,
    threshold: 1,
    direction: "upper",
    end: PERIOD,
    evidence: [],
  });
  w.store.appendEvent("retro.solver-start", {
    problem,
    session: "retro:x",
    date: PERIOD,
    round: 1,
  });
  w.store.appendEvent("retro.proposal", {
    problem,
    type: "tactical",
    text: "Title\nbody",
    by: "x",
  });
  w.finding("slow-gate", { idle_slot_hours: 6 });
  w.store.appendEvent("retro.start", { period: PERIOD });
  w.store.appendEvent("retro.summary", { period: PERIOD });
  const snapshot = () =>
    LEGACY.map((k) => w.store.eventsOfKind(k).map((e) => JSON.stringify([e.id, e.data])));
  const before = snapshot();
  const spawned: (readonly string[])[] = [];
  const ctx: RetroDeps = {
    config: configOf({ enabled: true }),
    store: w.store,
    env: w.seams.env,
    spawn: async (argv) => {
      spawned.push(argv);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    stop: async () => null,
    fail: (f) => {
      throw new Error(f);
    },
  };
  // The tick: it queues and nothing else.
  await retroStep(ctx, w.clock.now());
  expect(w.store.eventsOfKind("retro.solve-queued")).toHaveLength(1);
  expect(w.writes()).toHaveLength(0);
  expect(spawned.filter((a) => a.includes("--prompt") && a.join(" ").includes("problem"))).toEqual(
    [],
  );
  // The poll starts the child, which here runs the period in this process.
  const runs: Promise<unknown>[] = [];
  startSolveChildren({
    store: w.store,
    config: ctx.config,
    alive: () => true,
    start: () => {
      const token = activeClaim(w.store, PERIOD)?.token ?? "";
      runs.push(runPeriod(w.seams, PERIOD, token));
      return { pid: process.pid };
    },
    warn: () => {},
  });
  await Promise.all(runs);
  expect(w.store.eventExists("retro.solve-done", { period: PERIOD })).toBe(true);
  expect(w.writes().map((c) => c.op)).toEqual(["createCard"]);
  expect(snapshot()).toEqual(before);
});
