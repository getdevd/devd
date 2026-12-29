/** A need with a check is met by devd when the command exits 0 on the need's machine. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { addOwnerNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { CHECK_CALL_MS, type CheckOutcome } from "../../../src/core/owner-need-check.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const SID = "00000000-0000-4000-8000-000000000001";
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world(runs: CheckOutcome[]) {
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
    projects: { p: { repo: "/r", connection: "c" }, q: { repo: "/q", connection: "c" } },
    tick: { auto_spawn: true },
    machines: { hq: { slots: 1 } },
    maxEngineers: 1,
  };
  const wt = join(dir, "wt");
  mkdirSync(wt);
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  insertOpen(store, {
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: wt,
    status: "running",
    started_at: START,
  });
  runner.status_.set(SID, "running");
  fake.put("A-1", "In Progress", "held card");
  fake.put("B-1", "Todo", "ready card");
  addLiveTl(store, ["p"], clock.now(), runner);
  const rawLife: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: config.machines ?? {},
    maxEngineers: 1,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const life = rawLife;
  const spawned: string[] = [];
  const ran: { machine: string; command: string; stops: number }[] = [];
  const told: { to: string; text: string }[] = [];
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ rows: [] }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      runCheck: async (machine, command) => {
        ran.push({ machine, command, stops: runner.stops.length });
        return runs.shift() ?? { exit: 1, timedOut: false };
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
    escalation: { to: ["tl", "em", "owner"], afterTicks: 1 },
    tell: async (argv) => {
      told.push({ to: String(argv[1]), text: String(argv[2]) });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const flags: unknown[] = [];
  const pass = async (project = "p") => {
    flags.push(...(await produceRules(project, ctx)));
    clock.advance(10 * MIN);
  };
  const need = (check: string, card = "A-1", machine = "hq") =>
    addOwnerNeed(store, {
      card,
      what: "the staging key",
      env: null,
      machine,
      project: "p",
      by: SID,
      check,
    });
  return { store, runner, told, pass, need, ran };
}

describe("an owner need with a check", () => {
  test("runs its check after the live Engineer of the card is stopped", async () => {
    const w = world([{ exit: 1, timedOut: false }]);
    w.need("test -f /a");
    await w.pass();
    expect(w.ran).toEqual([{ machine: "hq", command: "test -f /a", stops: 1 }]);
    expect(w.runner.stops).toEqual([SID]);
  });

  test("meets the need and resumes the Engineer once when the check passes", async () => {
    const w = world([
      { exit: 1, timedOut: false },
      { exit: 0, timedOut: false },
    ]);
    w.need("test -f /a");
    await w.pass();
    expect(w.runner.resumes).toEqual([]);
    await w.pass();
    await w.pass();
    expect(unmetOwnerNeeds(w.store)).toEqual([]);
    expect(w.runner.resumes).toEqual([SID]);
  });
});

describe("the deadline of a worker check", () => {
  test("is longer than the 30 second limit of the command, so a late pass is not lost", async () => {
    expect(CHECK_CALL_MS).toBeGreaterThan(30_000);
    const clock = new FakeClock(START);
    const calls = new TickCalls(clock, { budgetMs: 150_000 });
    const worker = calls.worker({
      live: async () => {
        throw new Error("no");
      },
      stopUnit: async () => {
        throw new Error("no");
      },
      checkRun: async () => {
        // The check ends 40 seconds in: past the command limit, inside the start overhead.
        await clock.sleep(40_000);
        return ok({ result: "ok", exit: 0, timed_out: false });
      },
    });
    const res = await worker.checkRun?.("w1", { command: "true" });
    expect(res?.ok).toBe(true);
  });
});
