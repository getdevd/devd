/** The send sites of the slot rules in `src/tick/finish.ts`: a start, a stopped launch, an idle stop. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { fillSlots, type SlotCtx, stopIdleEngineer } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../fake-tracker.ts";
import { addLiveTl } from "../live-tl.ts";
import { passTodoCards } from "../spec-pass.ts";
import { StubRunner } from "../stub-runner.ts";
import { tempDir } from "../tmp.ts";
import { NOW, type Ran, type Site } from "./kit.ts";
import { storeTell } from "./tick-kit.ts";

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** One project `p` with a live TL, one ready spec-passed card, and a spawn seam that answers `exit`. */
async function startRun(exit: number, passes: number): Promise<Ran> {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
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
    projects: { p: { repo: "/r", connection: "c" } },
    tick: { auto_spawn: true },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  fake.put("A-1", "Todo", "first");
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: fakeFactory({ c: fake }).factory,
    store,
    life: { clock, runner: addLiveTl(store, ["p"], clock.now()) },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    seams: {
      spawn: async () => ({
        exitCode: exit,
        stdout: "",
        stderr: exit === 0 ? "" : "boom: no disk\n",
      }),
    },
    tell: storeTell(store),
  };
  const after = store.maxMessageId();
  for (let i = 0; i < passes; i++) await fillSlots(ctx, "p");
  return { store, after };
}

/** An Engineer that is idle after two nudges, with no tool running. */
async function idleRun(): Promise<Ran> {
  const ID = "00000000-0000-4000-8000-000000000001";
  const T0 = 1_000_000;
  const dir = tempDir();
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  class Rig extends StubRunner {
    override async activity() {
      return ok({ quiet_s: 0, tool_running: false });
    }
    override async pane() {
      return ok("line one\nline two\n");
    }
  }
  const runner = new Rig();
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  for (let i = 0; i < 2; i++) {
    store.setIdleSince(ID, T0);
    store.takeNudge(ID, ["eng:A-1", ID], 2);
  }
  store.setIdleSince(ID, T0 - 301 * 1000);
  const life = { store, runner, clock, lockDir: join(dir, "locks"), rolesDir: join(dir, "roles") };
  const after = store.maxMessageId();
  await stopIdleEngineer({ store, life, tally: newTally(), failed: false }, "p1");
  return { store, after };
}

export const FINISH_SITES: Site[] = [
  {
    id: "tick/finish.ts:startedOk:engineer-started",
    rows: [{ kind: "engineer-started", to: "tl:p", state: "record" }],
    run: () => startRun(0, 1),
  },
  {
    id: "tick/finish.ts:recordLaunch:launch-stopped",
    only: "launch-stopped",
    rows: [{ kind: "launch-stopped", to: "tl:p", state: "pending" }],
    run: () => startRun(1, 2),
  },
  {
    id: "tick/finish.ts:stopIdleRow:engineer-idle-ask",
    only: "engineer-idle-ask",
    rows: [{ kind: "engineer-idle-ask", to: "tl:p1", state: "pending" }],
    run: idleRun,
  },
];
