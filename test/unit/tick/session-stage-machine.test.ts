/** A scan row finds the session it names: a verifier on HQ of a card whose Engineer runs on a worker. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T0 = 1_800_000_000_000;
const sid = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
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

function world() {
  const dir = tempDir("devd-session-stage-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const add = (n: number, name: string, card: string, machine: string, verifier: boolean) =>
    store.insertSession({
      session_id: sid(n),
      name,
      role: "engineer",
      card_id: card,
      project: "p",
      machine,
      runtime: "fake",
      handle: sid(n),
      cwd: dir,
      status: "running",
      started_at: T0,
      ...(verifier ? { verifier: true } : {}),
    });
  for (const card of ["A-1", "A-2"]) {
    fake.put(card, "In Progress", `card ${card}`, "text", { project: "P" });
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(card),
      title: card,
      state_id: "s-progress",
      state_name: "In Progress",
      url: "",
      refreshed_at: T0,
    });
  }
  add(1, "eng:A-1", "A-1", "worker1", false);
  add(2, "ver:A-1", "A-1", "hq", true);
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const rows = [
    // The verifier of A-1 on HQ, idle (stopRow) and gone (actOnRow).
    {
      card_id: "A-1",
      machine: "hq",
      address: "hq/ver:A-1",
      state: "running",
      attention: "quiet",
      idle_s: 99999,
      tool_running: false,
    },
    { card_id: "A-1", machine: "hq", address: "hq/ver:A-1", state: "gone", attention: "gone" },
    // A-2 has no session at all on hq.
    {
      card_id: "A-2",
      machine: "hq",
      address: "hq/eng:A-2",
      state: "running",
      attention: "quiet",
      idle_s: 99999,
      tool_running: false,
    },
    { card_id: "A-2", machine: "hq", address: "hq/eng:A-2", state: "gone", attention: "gone" },
  ];
  const runner = new StubRunner();
  const life: LifecycleDeps = {
    store,
    clock,
    runner,
    runnerFor: () => runner,
    machines: config.machines,
    maxEngineers: 4,
    ensure: async () => ok(undefined),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const ctx: TickCtx = {
    config,
    env: { K: "k" },
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0",
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows }), stderr: "" }),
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
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const errors = (card: string) =>
    store
      .eventsOfKind("tick.error")
      .filter((e) => String(e.data.error).includes(`no session for ${card} on`));
  return { ctx, store, errors };
}

test("a verifier row on HQ finds its session; an absent session still reports its machine", async () => {
  const w = world();
  await produceRules("p", w.ctx);
  expect(w.errors("A-1")).toHaveLength(0);
  expect(w.store.hasTickAct(`handoff-kept:${sid(2)}`)).toBe(true);
  const absent = w.errors("A-2");
  expect(absent.length).toBeGreaterThan(0);
  expect(String(absent[0]?.data.error)).toContain("no session for A-2 on hq");
});
