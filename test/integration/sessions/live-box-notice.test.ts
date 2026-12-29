import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { readBoxes, type SlotCtx, workerRoom } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { plantFullBox } from "../../helpers/full-box.ts";
import { roomyWorker } from "../../helpers/roomy-worker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { B, setup } from "../../helpers/worker-setup.ts";

setDefaultTimeout(30_000);

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

test("the real worker live reply at 2/2 gives no spawn and no free-slot tell through a tick pass", async () => {
  // The real handler, on a box with one devd Engineer slot and one external session, cap 2.
  // Each git child of the start has a 0.5 s deadline: at most 8 in a row, 4 s, under the 6 s budget with setup.
  const worker = await setup({ worktreeGitTimeoutMs: 500 });
  worker.boxEnv.DEVD_BOX_MAX_CHILDREN = "2";
  plantFullBox(worker.box.dir, worker.box.ports);
  const out = await worker.cli(["worker", "live"], "{}");
  expect(out.code).toBe(0);
  const answer = await workerClient(sequencedTransport([ran(0, out.out)])).live("w1");
  if (!answer.ok || answer.value.result !== "ok") throw new Error("no live reply");
  expect(answer.value.box).toEqual({ n: 2, cap: 2 });

  // The tick side: one devd Engineer on w1, a ready card, an idle TL.
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const row = (id: string, name: string, role: "tl" | "engineer", machine: string) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: "p",
      machine,
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: NOW,
    });
  row("tl-p", "tl:p", "tl", "hq");
  store.setIdleSince("tl-p", NOW - 120_000);
  row("e1", "eng:Z-1", "engineer", "w1");
  const config: Config = {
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
    machines: {
      hq: { slots: 4 },
      w1: {
        slots: 2,
        ssh: { host: "w1", user: "u", key: "/k" },
        repos: { p: ["/w1/p"] },
      },
    },
  };
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "Todo", "first");
  store.setMachinePower({ machine: "w1", state: "running", changed_at: 1, idle_polls: 0 });
  const home = join(dir, ".devd");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, claude_model: "m" }));
  const rows = JSON.stringify({
    rows: [
      {
        session_id: "tl-p",
        name: "tl:p",
        state: "waiting-in-hook",
        attention: "quiet",
        idle_s: 120,
        tool_running: false,
        card_id: null,
        machine: "hq",
      },
    ],
  });
  let reply = answer;
  const liveWaits: (number | undefined)[] = [];
  const told: string[][] = [];
  const spawned: string[][] = [];
  const done = { exitCode: 0, stdout: "", stderr: "" };
  const deps: CliDeps = {
    clock,
    env: { HOME: dir, K: "key" },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: fakeFactory({ c: fake }).factory,
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: rows, stderr: "" }),
        tell: async (argv) => {
          told.push([...argv]);
          return done;
        },
        raiseCap: async () => done,
        spawn: async (argv) => {
          spawned.push([...argv]);
          return done;
        },
        // The reply of the real handler, through the worker client, is what the pass reads.
        worker: {
          live: async (_alias, timeoutMs) => {
            liveWaits.push(timeoutMs);
            return reply;
          },
          stopUnit: async () => ({ ok: true, value: { result: "stopped", session_id: "s" } }),
        },
      },
    },
  };
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new StubRunner(),
    lockDir: join(home, "locks"),
    rolesDir: join(dir, "roles"),
  };
  await tickPass(deps, config, life, main);
  expect(told).toEqual([]);
  expect(spawned).toEqual([]);
  // One live call served the orphan check, the fill pass and the notice: the count came from it.
  expect(liveWaits).toHaveLength(1);
  // The orphan check made that call (it waits for the rest of its stage), not the 15 s fallback read.
  expect(liveWaits[0]).not.toBe(15_000);

  // Control: the same pass with a count of 1/2 from the worker names the free slot.
  reply = { ok: true, value: { ...answer.value, box: { n: 1, cap: 2 } } };
  clock.advance(11 * 60_000);
  await tickPass(deps, config, life, main);
  expect(told).toHaveLength(1);

  // The room, from the real handler's reply: one devd Engineer on w1 and a full box leave none.
  const roomCtx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: fakeFactory({ c: fake }).factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    boxCounts: new Map(),
    tell: async () => done,
    seams: {
      spawn: async () => done,
      worker: { live: async () => answer, stopUnit: roomyWorker.stopUnit },
    },
  };
  await readBoxes(roomCtx);
  expect(roomCtx.boxCounts?.get("w1")).toEqual({ n: 2, cap: 2 });
  expect(workerRoom(roomCtx, "p").room).toBe(0);

  // The spawn side: a second start through the worker entry point on the same ledger is refused.
  const second = await worker.start({ attempt: B, card: "A-2" });
  expect(second.code).not.toBe(0);
  expect(JSON.parse(second.out).reason).toStartWith("refused box-full: box full: 2/2: ");
  expect(worker.fake.specs).toHaveLength(0);
});
