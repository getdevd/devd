import { join } from "node:path";
import type { SolveSeams } from "../../src/cli/retro-solve.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { Config } from "../../src/core/config.ts";
import { Store } from "../../src/core/store.ts";
import { claimPeriod } from "../../src/poll/retro-solve-claim.ts";
import { type FakeCall, FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { tempDir } from "./tmp.ts";

export const PERIOD = "2026-12-10";
/** 2026-12-10 10:00 UTC, after the retro hour. */
const T0 = Date.UTC(2026, 11, 10, 10);

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-done", name: "Done", type: "completed" },
];

export const configOf = (extra: Record<string, unknown> = {}): Config =>
  Config.parse({
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "KEY",
        states: { ready: "Todo", in_progress: "Todo", in_review: "Todo", done: "Done" },
      },
    },
    projects: { p: { repo: "/r/o/p", connection: "c" } },
    em: { timezone: "UTC" },
    retro: { enabled: true, hour: 9, fix_project: "p", ...extra },
    models: { retro: "claude-opus-5-5" },
  });

export const GOOD = {
  condition: "the gate reruns the whole suite",
  change: "run the affected tests only",
};

/** Calls of the fake tracker that change the tracker. */
const WRITES: ReadonlySet<FakeCall["op"]> = new Set([
  "createCard",
  "updateCard",
  "comment",
  "setState",
  "setMilestone",
  "setPriority",
  "addBlocks",
  "removeBlocks",
  "createMilestone",
  "updateMilestone",
]);

/** A tracker that holds its project, so a card made in it is found again by the project. */
class ProjectTracker extends FakeTracker {
  constructor() {
    super(STATES);
    this.strict = true;
    this.projectList = [{ id: "p", name: "p", url: "" }];
  }
}

/** A store with a fake tracker, scripted solver and reviewer answers, and a queued period. */
export function world(config: Config = configOf()) {
  const home = tempDir();
  const clock = new FakeClock(T0);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new ProjectTracker();
  const { factory } = fakeFactory({ c: tracker });
  const calls = { solve: 0, review: 0 };
  const answers = {
    solve: (_name: string): unknown => GOOD,
    review: (_name: string): "PASS" | "FAIL" => "PASS",
  };
  const finding = (name: string, cost: Record<string, number>, period = PERIOD) =>
    store.saveGap({
      project: "",
      cause_kind: "pattern",
      resource: name,
      state: "open",
      cards: [],
      count_at_report: 0,
      waiting_at: clock.now(),
      landed_at: null,
      finding: {
        cause: `cause of ${name}`,
        fix: `fix of ${name}`,
        shapes: [`s-${name}`],
        cost,
        run: `retro:${period}`,
      },
    });
  const queue = (period = PERIOD) => {
    store.appendEvent("retro.summary", { period });
    store.appendEvent("retro.solve-queued", { period });
  };
  const seams: SolveSeams = {
    store,
    config,
    env: { HOME: home, DEVD_HOME: home, KEY: "k" },
    clock,
    tracker: factory,
    metrics: () => "{}",
    warn: () => {},
    solve: async (i) => {
      calls.solve += 1;
      return { ok: true, value: answers.solve(i.finding.name) };
    },
    review: async (i) => {
      calls.review += 1;
      return { ok: true, value: { verdict: answers.review(i.finding.name), findings: "ok" } };
    },
  };
  const claim = (period = PERIOD) => {
    const got = claimPeriod(store, period, { pid: process.pid, started: null }, () => false);
    if (!got.ok) throw new Error(got.why);
    return got.token;
  };
  const writes = () => tracker.calls.filter((c) => WRITES.has(c.op));
  return { home, clock, store, tracker, seams, calls, answers, finding, queue, claim, writes };
}
