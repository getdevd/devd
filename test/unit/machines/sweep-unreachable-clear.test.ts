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
import { newTally } from "../../../src/tick/pass.ts";
import { episodeFlags, storeReach } from "../../../src/tick/rules.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The real cap of one test: a sweep that hangs fails the test instead of the run. */
const CAP_MS = 30_000;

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

type Unit = "alive" | "ended" | "silent";

/** A VM that answers or not, one `unreachable` row on it, and one sweep pass at a time. */
function rig(home = tempDir()) {
  mkdirSync(join(home, ".devd"), { recursive: true });
  const clock = new FakeClock(1_000_000);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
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
  let unit: Unit = "silent";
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
  const runner = createClaudeRunner({
    clock,
    logger,
    lockDir: tempDir(),
    model: "m",
    env: { HOME: tempDir() },
    sandbox: { passed: false },
    procDir: tempDir(),
    exec: async (req: RunRequest) => {
      if (unit === "silent")
        return err<RunError>({ kind: "spawn-failed", executable: "ssh", detail: "refused" });
      if (req.cmd === "tmux") return out({ stdout: "s: 1 windows\n" });
      return out({ stdout: unit === "alive" ? "active\n" : "inactive\n" });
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
  const warnings = () =>
    `warnings: ${JSON.stringify(logger.lines.flatMap((l) => (l.kind === "message" && l.level === "warn" ? [l.text] : [])))}`;
  const sweep = async (next: Unit) => {
    unit = next;
    // The sleep of the FakeClock in the confirm wait moves the virtual clock. A hang ends at the
    // real cap of each test (CAP_MS), which fails it with a message.
    await sweepMachines(deps);
  };
  const makeUnreachable = () =>
    store.markSessionUnreachable(ID, {
      error: "ssh failed",
      power_state: "running",
      last_activity_at: 1,
      liveness: null,
    });
  const row = () => store.getSession(ID);
  /** Fails with the warnings of the logger, which name why a sweep left the row as it is. */
  const expectStatus = (want: string) => {
    const got = row()?.status;
    if (got !== want) throw new Error(`expected status ${want}, got ${got}. ${warnings()}`);
  };
  const notices = () => store.eventsOfKind("session.unreachable").length;
  return { dbPath, clock, store, sweep, makeUnreachable, row, notices, expectStatus };
}

describe("a sweep returns an unreachable row to its true state", () => {
  test(
    "a unit that ended normally makes the row gone",
    async () => {
      const r = rig();
      r.makeUnreachable();
      await r.sweep("ended");
      r.expectStatus("gone");
      expect(r.row()?.exit_reason).toBeNull();
      expect(r.row()?.unreachable_since).toBeNull();
    },
    CAP_MS,
  );

  test(
    "a recorded block is the exit reason of the gone row",
    async () => {
      const r = rig();
      r.makeUnreachable();
      r.store.appendEvent("card.blocked", { session: ID, card: "A-1", reason: "need input" });
      await r.sweep("ended");
      r.expectStatus("gone");
      expect(r.row()?.exit_reason).toBe("blocked");
    },
    CAP_MS,
  );

  test(
    "an operator stop of an unreachable row stays gone with its stop reason",
    async () => {
      const r = rig();
      r.makeUnreachable();
      // The schema allows an exit reason only on a gone row, so the stop path makes the row gone.
      expect(r.store.recordSessionExit(ID, "stop", "em")).toBe(true);
      await r.sweep("ended");
      r.expectStatus("gone");
      expect(r.row()?.exit_reason).toBe("stop");
    },
    CAP_MS,
  );

  test(
    "a unit that still runs makes the row running again",
    async () => {
      const r = rig();
      r.makeUnreachable();
      await r.sweep("alive");
      r.expectStatus("running");
      expect(r.row()?.unreachable_since).toBeNull();
    },
    CAP_MS,
  );

  test(
    "a silent machine keeps the row and the tick rules queue one notice per episode",
    async () => {
      const r = rig();
      const ctx = { failed: false, tally: newTally(), store: r.store };
      const scan = (attention: string) =>
        storeReach(ctx, { card_id: "A-1", machine: "vm", attention, error: "ssh failed" });
      const notices = () => {
        episodeFlags(ctx, "p1", []);
        return r.store.eventsOfKind("tick.flag").length;
      };
      scan("unreachable");
      expect(notices()).toBe(1);
      await r.sweep("silent");
      await r.sweep("silent");
      scan("unreachable");
      r.expectStatus("unreachable");
      expect(notices()).toBe(1);
      await r.sweep("alive");
      r.expectStatus("running");
      expect(notices()).toBe(1);
      r.clock.advance(60_000);
      scan("unreachable");
      expect(notices()).toBe(2);
    },
    CAP_MS,
  );
});
