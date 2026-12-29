import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { type SweepDeps, sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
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
  const claude = createClaudeRunner({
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
  // The stop result of each call, so a failed assertion names what the stop did.
  const stops: string[] = [];
  const runner: typeof claude = {
    ...claude,
    async stop(session, report) {
      const res = await claude.stop(session, report);
      stops.push(JSON.stringify(res));
      return res;
    },
  };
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
    `stops: ${JSON.stringify(stops)}; warnings: ${JSON.stringify(logger.lines.flatMap((l) => (l.kind === "message" && l.level === "warn" ? [l.text] : [])))}`;
  const sweep = async (next: Unit) => {
    unit = next;
    const work = sweepMachines(deps);
    let over = false;
    const finished = work.finally(() => {
      over = true;
    });
    for (let i = 0; i < 50 && !over; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      clock.advance(5_000);
    }
    if (!over) throw new Error("sweep did not settle");
    await finished;
  };
  const makeUnreachable = () =>
    store.markSessionUnreachable(ID, {
      error: "ssh failed",
      power_state: "running",
      last_activity_at: 1,
      liveness: null,
    });
  const row = () => store.getSession(ID);
  const notices = () => store.eventsOfKind("session.unreachable").length;
  return { dbPath, clock, store, sweep, makeUnreachable, row, notices, warnings };
}

/** The compile, when this file is the first to ask for the binary. */
const COMPILE_MS = 95_000;
/** One child: the compiled `devd sessions --json`. */
const CHILD_MS = 15_000;

let binary = "";

beforeAll(async () => {
  binary = await buildHostBinary();
}, COMPILE_MS + 10_000);

describe("devd sessions --json after a sweep repaired an unreachable row", () => {
  test(
    "the row is gone and has no machine_reachable key",
    async () => {
      const home = tempDir("devd-unreachable-clear-");
      const r = rig(home);
      writeFileSync(
        join(home, ".devd", "config.json"),
        JSON.stringify({
          claude_model: "claude-sonnet-5-5",
          projects: { p1: { repo: "/r/o/one" } },
        }),
      );
      r.makeUnreachable();
      await r.sweep("ended");
      const res = await exec({
        cmd: binary,
        args: ["sessions", "--json"],
        cwd: home,
        env: childEnv(home),
        purpose: "test: devd sessions --json",
        timeoutMs: CHILD_MS,
      });
      expect(res.exitCode).toBe(0);
      const rows: Record<string, unknown>[] = JSON.parse(res.stdout).sessions;
      expect(rows).toHaveLength(1);
      if (rows[0]?.state !== "gone")
        throw new Error(`expected state gone, got ${rows[0]?.state}. ${r.warnings()}`);
      expect(rows[0] !== undefined && "machine_reachable" in rows[0]).toBe(false);
    },
    CHILD_MS + 10_000,
  );
});
