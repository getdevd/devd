import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { type SweepDeps, sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const MACHINES: NonNullable<SweepDeps["config"]["machines"]> = {
  vm: {
    slots: 1,
    ssh: { host: "vm.tail.net", user: "dev", key: "/keys/id" },
    repos: { p1: ["/r"] },
    provider: { kind: "gce", project: "p", zone: "z", instance: "i", account: "a@b.c" },
  },
};

const out = (over: Partial<RunOutput>): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 1,
    ...over,
  });

/** The rig of sweep-unreachable-clear.test.ts, with a unit read that waits for a gate. */
function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  // The sweep arms its pass-budget timer once it awaits the held read: that is the checkpoint.
  let reached!: () => void;
  const atCheckpoint = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const clock = new (class extends FakeClock {
    override timer(ms: number, fn: () => void) {
      reached();
      return super.timer(ms, fn);
    }
  })(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.setMachinePower({
    machine: "vm",
    state: "running",
    changed_at: 0,
    idle_polls: 0,
    idle_since: null,
  });
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "vm",
    runtime: "claude",
    handle: "unit",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  const provider: MachineProvider = {
    async start() {
      return ok(undefined);
    },
    async stop() {
      return ok(undefined);
    },
    async identity() {
      return ok({ id: "unused", probe: ["true"] });
    },
    async status() {
      return ok({ state: "running", raw: "RUNNING" });
    },
  };
  const logger = new MemoryLogger(clock);
  let started!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runner = createClaudeRunner({
    clock,
    logger,
    lockDir: tempDir(),
    model: "m",
    env: { HOME: tempDir() },
    sandbox: { passed: false },
    procDir: tempDir(),
    exec: async (req: RunRequest) => {
      if (req.cmd === "tmux") return out({ stdout: "s: 1 windows\n" });
      started();
      await gate;
      return out({ stdout: "inactive\n" });
    },
  });
  const deps: SweepDeps = {
    config: { machines: MACHINES, connections: {}, sweep: { idle_minutes: 1000 } },
    store,
    clock,
    providers: () => provider,
    logger,
    runnerFor: () => runner,
    worker: {
      async live() {
        return ok({ result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 });
      },
      async status() {
        return err({ kind: "no-answer", detail: "no answer" });
      },
    },
    lockDir: tempDir(),
    warn: () => {},
  };
  store.markSessionUnreachable(ID, {
    error: "ssh failed",
    power_state: "running",
    last_activity_at: 1,
    liveness: null,
  });
  return {
    clock,
    store,
    deps,
    readStarted,
    atCheckpoint,
    release,
    row: () => store.getSession(ID),
    warnings: () =>
      logger.lines.flatMap((l) => (l.kind === "message" && l.level === "warn" ? [l.text] : [])),
  };
}

/** The old driver: 50 event-loop turns of 5 000 ms on the virtual clock. */
async function oldDriverTurns(clock: FakeClock) {
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    clock.advance(5_000);
  }
}

/** The new helper: awaits the sweep and never drives the clock by turns. */
async function newHelper(work: Promise<unknown>) {
  await work;
}

describe("a sweep whose unit read is slow", () => {
  test("the old driver runs the virtual clock past the pass budget and the row is not cleared", async () => {
    const r = rig();
    const work = sweepMachines(r.deps);
    await r.readStarted;
    await oldDriverTurns(r.clock);
    r.release();
    await work;
    // The turns moved the clock 250 000 ms, past the 65 000 ms budget: the pass names no row.
    expect(r.warnings().some((w) => w.includes("ran out of time"))).toBe(true);
    expect(r.row()?.status).toBe("unreachable");
  });

  test("the new helper waits for the read and the row is gone", async () => {
    const r = rig();
    const work = sweepMachines(r.deps);
    await r.readStarted;
    await r.atCheckpoint;
    r.release();
    await newHelper(work);
    expect(r.row()?.status).toBe("gone");
    expect(r.row()?.exit_reason).toBeNull();
    expect(r.row()?.unreachable_since).toBeNull();
  });
});
