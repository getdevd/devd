import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionRef, SessionRunner } from "../../../src/sessions/runner.ts";
import { FakeSlotPorts } from "../../helpers/fake-slot-ports.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The unit of the session, written out so a broken unit name in the code cannot hide. */
const UNIT = "devd-session-11111111-1111-4111-8111-111111111111";

const SESSION: SessionRef = {
  sessionId: "11111111-1111-4111-8111-111111111111",
  name: "eng:A-1",
  runtime: "claude",
  handle: UNIT,
};

/** A probe process that ran and exited with `exitCode`, printing `stdout`. */
const exited = (exitCode: number, stdout: string): Result<RunOutput, never> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 1,
  });

/** Loads `holdSlot` inside the test, so a base without it fails by assertion. */
async function loadHoldSlot() {
  const mod = await import("../../../src/sessions/spawn.ts").catch(() => null);
  expect(mod?.holdSlot).toBeDefined();
  expect(mod?.startHere).toBeDefined();
  if (mod === null) throw new Error("the spawn module is missing");
  const slots = await import("../../../src/sessions/slots.ts");
  const host = await import("../../../src/sessions/claude/slot-ports.ts");
  const runner = await import("../../../src/sessions/claude/runner.ts");
  return {
    createClaudeRunner: runner.createClaudeRunner,
    holdSlot: mod.holdSlot,
    startHere: mod.startHere,
    createSlotLedger: slots.createSlotLedger,
    hostSlotPorts: host.hostSlotPorts,
  };
}

async function setup() {
  const { holdSlot, startHere, createSlotLedger, hostSlotPorts, createClaudeRunner } =
    await loadHoldSlot();
  const dir = tempDir("devd-hold-slot-");
  const clock = new FakeClock();
  const fake = new FakeSlotPorts();
  /** Each process the real pid reads and the real runner's stop start, in order. */
  const requests: RunRequest[] = [];
  const probes = () => requests.map((r) => `${r.cmd} ${(r.args ?? []).join(" ")}`);
  /** How the tmux read, the unit's MainPID read and the unit's stop answer. */
  const answers = { tmux: exited(1, ""), unit: exited(1, ""), stop: exited(1, "") };
  const exec = async (req: RunRequest): Promise<Result<RunOutput, never>> => {
    requests.push(req);
    if (req.cmd === "tmux") return answers.tmux;
    switch (req.args?.[1]) {
      case "show":
        return answers.unit;
      case "stop":
        return answers.stop;
      default:
        // The status check after a stop that failed: the unit is still active.
        return exited(0, "active\n");
    }
  };
  const logger = new MemoryLogger(clock);
  const host = hostSlotPorts({ clock, logger, env: {}, exec, platform: "linux" });
  // An empty process table, so a stop does not read the host's /proc (absent on macOS).
  const procDir = join(dir, "proc");
  mkdirSync(procDir);
  const runner = createClaudeRunner({
    clock,
    logger,
    lockDir: join(dir, "locks"),
    procDir,
    model: "claude-opus-5-5",
    env: { HOME: join(dir, "home") },
    exec,
  });
  // The real tmux and MainPID reads over a fake lock and fake process probes.
  const ports = { ...fake, serverPid: host.serverPid };
  const ledger = createSlotLedger({
    env: { DEVD_BOX_DIR: dir, HOME: join(dir, "home"), DEVD_BOX_MAX_CHILDREN: "4" },
    ports,
  });
  const taken = await ledger.take(SESSION.name, process.pid, { sessionId: SESSION.sessionId });
  if (!taken.ok) throw new Error(taken.error.detail);
  const files = () => {
    const slots = join(dir, "slots");
    return existsSync(slots) ? readdirSync(slots).sort() : [];
  };
  return {
    holdSlot,
    startHere,
    logger,
    dir,
    ledger,
    runner,
    probes,
    requests,
    answers,
    slot: taken.value,
    files,
    clock,
  };
}

/** The two reads of the pid that fail, as the real reads start them. */
const PID_READS = (id: string) => [
  `tmux -L devd-${id} display-message -p #{pid}`,
  `systemctl --user show -p MainPID --value ${UNIT}`,
];

describe("holdSlot when the tmux server's pid cannot be read", () => {
  test("a stop that fails every attempt still removes the slot, so the starter's pid is in none", async () => {
    const s = await setup();
    // Before the hold, the slot holds the starter's pid.
    expect(readFileSync(s.slot.file, "utf8")).toBe(`${SESSION.name}\n${process.pid}\n`);

    const held = await s.holdSlot(s.slot, SESSION, s.ledger, s.runner, s.clock);

    // Each injected failure is recorded: the tmux read, the MainPID read, and three real
    // stop requests (each followed by the status check), all on the session's unit.
    const stop = `systemctl --user stop ${UNIT}`;
    const status = `systemctl --user is-active ${UNIT}`;
    // An unreadable pane gets no exit command: each stop reads the pane, then goes to systemctl.
    const pane = `tmux -L devd-${SESSION.sessionId} capture-pane -p -J -t devd-${SESSION.sessionId} -S -1`;
    expect(s.probes()).toEqual([
      ...PID_READS(SESSION.sessionId),
      pane,
      stop,
      status,
      pane,
      stop,
      status,
      pane,
      stop,
      status,
    ]);
    expect(held?.stopped).toBe(false);
    expect(held?.detail).toContain("could not read the pid of the tmux server of session");
    expect(held?.detail).toContain("the session did not stop");
    expect(held?.detail).toContain("devd stop eng:A-1");
    expect(s.files()).toEqual([]);
    expect(existsSync(s.slot.file)).toBe(false);
  });

  test("a stop that works removes the slot and says the session is stopped", async () => {
    const s = await setup();
    s.answers.unit = exited(0, "0\n");
    s.answers.stop = exited(0, "");
    const held = await s.holdSlot(s.slot, SESSION, s.ledger, s.runner, s.clock);
    expect(s.probes()).toEqual([
      ...PID_READS(SESSION.sessionId),
      `tmux -L devd-${SESSION.sessionId} capture-pane -p -J -t devd-${SESSION.sessionId} -S -1`,
      `systemctl --user stop ${UNIT}`,
    ]);
    expect(held?.stopped).toBe(true);
    expect(held?.detail).toContain("could not read the pid of the tmux server");
    expect(s.files()).toEqual([]);
  });

  test("a readable pid is written to the slot and the session is not stopped", async () => {
    const s = await setup();
    s.answers.tmux = exited(0, "5151\n");
    expect(await s.holdSlot(s.slot, SESSION, s.ledger, s.runner, s.clock)).toBeNull();
    expect(s.probes()).toEqual(PID_READS(SESSION.sessionId).slice(0, 1));
    expect(readFileSync(s.slot.file, "utf8")).toBe(`${SESSION.name}\n5151\n`);
  });
});

describe("the start path when the tmux server's pid cannot be read", () => {
  test("a start whose stop fails every attempt fails with the start code and detail and leaves no slot", async () => {
    const s = await setup();
    const store = Store.open(join(s.dir, "devd.db"), s.clock);
    if (!store.ok) throw new Error("the store did not open");
    // The real runner, except that its start returns the session at once.
    const runner: SessionRunner = { ...s.runner, start: async () => ok(SESSION) };
    const res = await s.startHere(
      {
        target: { role: "em" },
        prompt: undefined,
        cwd: s.dir,
        env: {},
        repo: null,
      },
      {
        store: store.value,
        runner,
        clock: s.clock,
        logger: s.logger,
        lockDir: join(s.dir, "locks"),
        rolesDir: join(s.dir, "roles"),
        slots: s.ledger,
      },
      s.slot,
    );

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("session");
    if (res.error.kind !== "session") return;
    expect(res.error.error.kind).toBe("start-failed");
    const detail = "detail" in res.error.error ? res.error.error.detail : "";
    expect(detail).toContain("could not read the pid of the tmux server of session");
    expect(detail).toContain("the session is still running and holds no slot");
    expect(detail).toContain("the session did not stop");
    // Both pid reads failed, then three stop requests, each on the session's own unit.
    expect(s.probes().filter((p) => p.startsWith("systemctl --user stop "))).toEqual([
      `systemctl --user stop ${UNIT}`,
      `systemctl --user stop ${UNIT}`,
      `systemctl --user stop ${UNIT}`,
    ]);
    expect(s.probes().slice(0, 2)).toEqual(PID_READS(SESSION.sessionId));
    // The starter's pid is in no slot file.
    expect(s.files()).toEqual([]);
  });
});
