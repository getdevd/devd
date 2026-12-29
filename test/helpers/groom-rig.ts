import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import type { Config, Connection } from "../../src/core/config.ts";
import { trackerIdOf } from "../../src/core/ids.ts";
import { Store } from "../../src/core/store.ts";
import { TickCalls } from "../../src/tick/calls.ts";
import { type GroomSeams, sha256 } from "../../src/tick/groom-state.ts";
import { newTally, type TickCtx, tickProject } from "../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { type FakeUnits, fakeUnits } from "./groom-units.ts";
import { passReadyCards } from "./ready-pass.ts";
import { specPass } from "./spec-pass.ts";
import { StubRunner } from "./stub-runner.ts";
import { tempDir } from "./tmp.ts";

const NOW = 1_800_000_000_000;
export const CARD_TEXT =
  "## What\n\nDo it.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Check it.\n";
const STATES = [
  { id: "s-back", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const conn = (team: string): Connection => ({
  kind: "linear",
  workspace: "w",
  team,
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});

/**
 * A tick context with one Backlog card (`<P>-1`, P the upper-case project name) for each
 * project, scripted groom seams that are run in-process by the fake units, and a ctx that runs
 * the real rules. `seams` replaces any of the default calls.
 */
export async function groomRig(
  opts: {
    projects?: readonly string[];
    seams?: Partial<GroomSeams>;
    tick?: NonNullable<Config["tick"]>;
    /** Projects that get no Backlog card. */
    noCard?: readonly string[];
    /** False: a launched unit does nothing; the test writes the result itself. */
    runUnits?: boolean;
    env?: Record<string, string>;
  } = {},
) {
  const projects = opts.projects ?? ["p"];
  const mod = await import("../../src/tick/rules.ts");
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fakes = new Map<string, FakeTracker>();
  const connections: Record<string, Connection> = {};
  const configured: NonNullable<Config["projects"]> = {};
  const config: Config = {
    connections,
    projects: configured,
    tick: { ready_floor: 2, ...opts.tick },
  };
  for (const project of projects) {
    const fake = new FakeTracker(STATES);
    passReadyCards(store, fake, "Todo");
    const id = `${project.toUpperCase()}-1`;
    if (!opts.noCard?.includes(project))
      fake.put(id, "Backlog", `card ${id}`, CARD_TEXT, {
        projectId: `P-${project}`,
        milestone: "M1",
        milestoneOrder: 1,
        rank: 1,
      });
    fakes.set(project, fake);
    connections[`c-${project}`] = conn(project.toUpperCase());
    configured[project] = { repo: "/r", connection: `c-${project}` };
  }
  const { factory } = fakeFactory(Object.fromEntries([...fakes].map(([p, f]) => [`c-${p}`, f])));
  const calls: { review: string[]; write: string[] } = { review: [], write: [] };
  const given: GroomSeams = {
    review: async (card) => {
      calls.review.push(card);
      const text = [...fakes.values()]
        .map((f) => f.descriptions.get(trackerIdOf(card)))
        .find((t) => t !== undefined);
      return { kind: "PASS", round: 1, findings: "VERDICT: PASS", sha: sha256(text ?? "") };
    },
    classify: async () => ({ ok: true, twoGoals: false, goalQuestion: false }),
    write: async (input) => {
      calls.write.push(input.text);
      return { ok: false, reason: "no writer" };
    },
    readFile: async () => null,
    ...opts.seams,
  };
  // The real review stores its PASS on the card's text, which the tick's admission check reads.
  const seams: GroomSeams = {
    ...given,
    review: async (card, ...rest) => {
      const result = await given.review(card, ...rest);
      const text = [...fakes.values()]
        .map((f) => f.descriptions.get(trackerIdOf(card)))
        .find((t) => t !== undefined);
      if (result.kind === "PASS" && text !== undefined) specPass(store, card, text);
      return result;
    },
  };
  // Loaded here, so that a test file of the helper loads on a base commit without the module.
  const unit = await import("../../src/tick/groom-unit.ts").catch(() => null);
  const units: FakeUnits = fakeUnits(
    opts.runUnits === false || unit === null
      ? undefined
      : (unitDir) => unit.runGroomUnit(unitDir, seams),
  );
  const tickCalls = new TickCalls(clock);
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config,
    env: { K: "k", HOME: dir, ...opts.env },
    tracker: tickCalls.tracker(factory),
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
    groom: seams,
    groomUnits: units,
    calls: tickCalls,
  };
  /** One pass of one project through the real rules. */
  const pass = (project = projects[0] ?? "p"): Promise<void> =>
    tickProject(project, ctx, mod.produceRules).then(() => undefined);
  const steps = () => store.eventsOfKind("groom.step").map((e) => e.data.step);
  return { ctx, store, fakes, clock, calls, seams, units, pass, steps, dir, config };
}
