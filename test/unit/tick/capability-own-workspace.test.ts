/**
 * A build card stored as a bare id is read at the stage it has in the workspace of the project,
 * not at the stage of a card with the same id in another workspace.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { capabilityNote, capabilityStep } from "../../../src/tick/capability.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

beforeAll(() => setBareIdCompat(false));
afterAll(() => setBareIdCompat(true));

const T0 = 1_800_000_000_000;
const STATES = [
  { id: "s-back", name: "Backlog", type: "backlog" },
  { id: "s-done", name: "Done", type: "completed" },
];
const linear = (workspace: string): Connection => ({
  kind: "linear",
  workspace,
  team: "X",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "Todo", in_review: "Todo", done: "Done" },
});

class Tracker extends FakeTracker {
  constructor() {
    super(STATES);
    this.strict = true;
    this.projectList = [{ id: "pid", name: "p", url: "u" }];
  }
}

type Stage = "backlog" | "done" | "canceled";

/** The project p reads workspace w; the build card X-1 has `own` there and `other` in workspace v. */
function world(own: Stage, other: Stage) {
  const dir = tempDir();
  const clock = new FakeClock(T0);
  const path = join(dir, "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const raw = new Database(path);
  const tracker = new Tracker();
  const { factory } = fakeFactory({ c: tracker });
  const config: Config = {
    connections: { c: linear("w"), d: linear("v") },
    projects: { p: { repo: "/r", connection: "c" } },
    machines: { hq: { slots: 1 } },
    maxEngineers: 1,
  };
  const runner = new StubRunner();
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life: {
      store,
      runner,
      runnerFor: () => runner,
      machines: config.machines ?? {},
      maxEngineers: 1,
      clock,
      lockDir: join(dir, "locks"),
      rolesDir: tempDir(),
      ensure: async () => ({ ok: true, value: undefined }),
    },
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const commit = "1".padStart(40, "0");
  raw.run(
    "INSERT INTO pmv_verdicts (card_id, commit_sha, verdict, criteria, at) VALUES (?, ?, 'CANNOT_JUDGE', ?, ?)",
    [
      "A-1",
      commit,
      JSON.stringify([
        {
          n: 1,
          verdict: "CANNOT_JUDGE",
          evidence: "no rig",
          cause: { kind: "test-environment", resource: "rig", project: "p" },
        },
      ]),
      T0,
    ],
  );
  const rows: [string, Stage][] = [
    ["w_X-1", own],
    ["v_X-1", other],
  ];
  for (const [card, stage] of rows)
    raw.run("INSERT INTO card_stage (card, stage, seq, set_at) VALUES (?, ?, 1, 1)", [card, stage]);
  // The build card is stored as the bare id.
  store.appendEvent("capability.created", { project: "p", resource: "rig", card: "X-1" });
  store.appendEvent("capability.linked", { card: "A-1", capability: "X-1", project: "p" });
  return { ctx, store, commit, reopened: () => store.eventsOfKind("capability.reopened").length };
}

describe("a bare build card id is read in the workspace of the project", () => {
  test("canceled there, at backlog in the other: no note", () => {
    const w = world("canceled", "backlog");
    expect(capabilityNote(w.ctx, "A-1", w.commit)).toBeNull();
  });

  test("done there, at backlog in the other: reopens once", async () => {
    const w = world("done", "backlog");
    await capabilityStep(w.ctx);
    await capabilityStep(w.ctx);
    expect(w.reopened()).toBe(1);
  });

  test("at backlog there, done in the other: does not reopen", async () => {
    const w = world("backlog", "done");
    await capabilityStep(w.ctx);
    expect(w.reopened()).toBe(0);
  });
});
