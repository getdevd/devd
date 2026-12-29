/** The send sites of the retro: the notices to the EM, the start ask, and the findings to the solver. */
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { type RetroDeps, retroGateStep } from "../../../src/tick/retro.ts";
import type { RetroReview } from "../../../src/tick/retro-types.ts";
import { FakeTracker, fakeFactory } from "../fake-tracker.ts";
import { tempDir } from "../tmp.ts";
import type { Ran, Row, Site } from "./kit.ts";

/** 2026-12-10 10:00 UTC: after the retro hour, outside the quiet hours. */
const T0 = Date.UTC(2026, 11, 10, 10);

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-prog", name: "In Progress", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];

function configOf(fixProject: boolean): Config {
  return Config.parse({
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "KEY",
        states: {
          ready: "Todo",
          in_progress: "In Progress",
          in_review: "In Progress",
          done: "Done",
        },
      },
    },
    projects: { p: { repo: "/r/o/p", connection: "c" } },
    em: { timezone: "UTC", quiet_start: "01:00", quiet_end: "02:00" },
    retro: { enabled: true, hour: 9, ...(fixProject ? { fix_project: "p" } : {}) },
    models: { retro: "claude-opus-5-5" },
  });
}

/** A retro over a real store, a fake tracker, and a queue of review answers. */
function world() {
  const home = tempDir();
  const clock = new FakeClock(T0);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const { factory } = fakeFactory({ c: new FakeTracker(STATES) });
  const answers: RetroReview[] = [];
  const ctx: RetroDeps = {
    config: configOf(true),
    store,
    env: { HOME: home, DEVD_HOME: home, KEY: "k" },
    spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    stop: async () => null,
    fail: () => {},
    filing: {
      review: async () => answers.shift() ?? { ok: false, reason: "no answer queued" },
      tracker: factory,
      clock,
    },
  };
  return { store, ctx, answers };
}

/** A stored problem with a proposal, as the solver leaves it. */
function problem(store: Store, type: "tactical" | "structural"): number {
  const id = store.appendEvent("retro.problem", {
    period: "2026-12-10",
    measure: "none_turns",
    name: "turn starts of standing sessions with the cause none",
    value: 30,
    threshold: 10,
    direction: "upper",
    end: new Date(T0).toISOString(),
    evidence: ["tl:p"],
  });
  store.appendEvent("retro.proposal", {
    problem: id,
    type,
    text: "Wake a TL only for a stored message\n\n## Goal\nSkip the empty wake.",
    by: "retro:2026-12-10-p1",
  });
  return id;
}

const PASS: RetroReview = {
  ok: true,
  verdict: "PASS",
  answer: "cause",
  reason: "the cause is the empty wake; the change skips it",
  findings: "",
  existing_card: null,
};
const FAIL: RetroReview = {
  ok: true,
  verdict: "FAIL",
  answer: "symptom",
  reason: "no",
  findings: "name the cause",
  existing_card: null,
};

const row = (kind: string, to: string): Row => ({ kind, to, state: "pending" });

/** A structural fix that passes, a fix that fails three rounds, and a pass with no fix project. */
async function closeRun(): Promise<Ran> {
  const w = world();
  const after = w.store.maxMessageId();
  problem(w.store, "structural");
  w.answers.push(PASS);
  await retroGateStep(w.ctx, T0);
  await retroGateStep(w.ctx, T0);
  const failing = problem(w.store, "tactical");
  for (let round = 1; round <= 3; round++) {
    w.answers.push(FAIL);
    if (round > 1)
      w.store.appendEvent("retro.proposal", {
        problem: failing,
        type: "tactical",
        text: `T${round}\n\nbody`,
        by: "x",
      });
    await retroGateStep(w.ctx, T0);
    await retroGateStep(w.ctx, T0);
  }
  await retroGateStep(w.ctx, T0);
  problem(w.store, "tactical");
  w.answers.push(PASS);
  const noProject = { ...w.ctx, config: configOf(false) };
  await retroGateStep(noProject, T0);
  await retroGateStep(noProject, T0);
  return { store: w.store, after };
}

/** A failed round while the solver session runs: the findings go to it as a message. */
async function returnRun(): Promise<Ran> {
  const w = world();
  const id = problem(w.store, "tactical");
  w.store.insertSession({
    session_id: "s-solver",
    name: "retro:2026-12-10-p1",
    role: "retro",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "retro",
    cwd: "/w",
    status: "running",
    started_at: T0,
    secret_hash: hashSessionSecret("s"),
  });
  w.store.appendEvent("retro.solver-start", {
    problem: id,
    session: "retro:2026-12-10-p1",
    file: "/f.json",
    date: "2026-12-10",
    round: 1,
  });
  w.answers.push(FAIL);
  const after = w.store.maxMessageId();
  await retroGateStep(w.ctx, T0);
  await retroGateStep(w.ctx, T0);
  return { store: w.store, after };
}

export const RETRO_SITES: Site[] = [
  {
    id: "tick/retro.ts:closeProblem:retro-no-fix,retro-no-project,retro-start-ask",
    rows: [row("retro-start-ask", "em"), row("retro-no-fix", "em"), row("retro-no-project", "em")],
    run: closeRun,
  },
  {
    id: "tick/retro.ts:returnToSolver:retro-return",
    rows: [row("retro-return", "s-solver")],
    run: returnRun,
  },
];
