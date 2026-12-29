/**
 * Unit proof of the post-deploy criterion: the global flag is off, one project turns it on by its
 * own override, and a control project inherits off. In one tick with no TL session, only the
 * override project starts its ready card; the store holds one `tick.engineer-start` and one
 * `session.start` that name the same card and session, and no `tl:<project>` row ever existed.
 */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function rig() {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: {
      slots: 2,
      ssh: { host: "h", user: "u", key: "/k" },
      repos: { sandbox: ["/w1/sandbox"], control: ["/w1/control"] },
    },
  };
  const config: Config = {
    linear: { key_file: keyFile },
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
      sandbox: {
        repo: "/r1",
        connection: "c",
        tracker_project: "sandbox",
        tick: { start_without_tl: true },
      },
      control: { repo: "/r2", connection: "c", tracker_project: "control" },
    },
    // The global value stays off.
    tick: { auto_spawn: true, start_without_tl: false },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  fake.projectList = [
    { id: "sid", name: "sandbox", url: "u" },
    { id: "cid", name: "control", url: "u" },
  ];
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  const spawned: string[] = [];
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx = (project: string): TickCtx => ({
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv: readonly string[]) => {
        const card = String(argv[3]);
        spawned.push(card);
        // The production spawn stores the session row, which stores `session.start`.
        store.insertSession({
          session_id: `s-${card}`,
          name: `eng:${card}`,
          role: "engineer",
          card_id: card,
          project,
          machine: "w1",
          runtime: "claude",
          handle: `h-${card}`,
          cwd: `/w1/${project}`,
          status: "running",
          started_at: clock.now(),
          by: { by: "tick", rule: "scheduler" },
        });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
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
  });
  const ready = (id: string, project: string, projectId: string) => {
    fake.put(id, "Todo", `card ${id}`, "", {
      milestone: "M5",
      milestoneOrder: 5,
      project,
      projectId,
    });
    specPass(store, id, "");
  };
  return { store, spawned, ctx, ready };
}

test("the override project starts its ready card with no TL; the control project does not", async () => {
  const r = rig();
  r.ready("S-1", "sandbox", "sid");
  r.ready("C-1", "control", "cid");
  // One tick: each project runs its pass.
  await produceRules("sandbox", r.ctx("sandbox"));
  await produceRules("control", r.ctx("control"));

  expect(r.spawned).toEqual(["S-1"]);
  const starts = r.store.eventsOfKind("tick.engineer-start");
  const sessions = r.store.eventsOfKind("session.start");
  expect(starts).toHaveLength(1);
  expect(sessions).toHaveLength(1);
  expect(starts[0]?.data).toMatchObject({ card: "S-1", project: "sandbox", rule: "scheduler" });
  expect(sessions[0]?.data.session).toBe(starts[0]?.data.session);
  expect(sessions[0]?.data.card).toBe(starts[0]?.data.card);
  expect(sessions[0]?.data).toMatchObject({ by: "tick", rule: "scheduler" });
  // No lead session of either project ever existed.
  expect(r.store.listSessions().filter((s) => s.role === "tl")).toEqual([]);
  // The control project's card stays unstarted, with no engineer-start for it.
  expect(starts.some((e) => e.data.card === "C-1")).toBe(false);
});
