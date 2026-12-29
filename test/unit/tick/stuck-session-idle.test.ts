/** A stuck Engineer session counts as idle for the VM idle stop; outside use still cancels it. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, type ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { OutsideReading } from "../../../src/machines/outside-use.ts";
import { sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import { type AuditCtx, runAudit } from "../../../src/tick/audit.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const START = 1_800_000_000_000;
const ENG = "00000000-0000-4000-8000-0000000000e1";
const NOTICE = /no pane change and run no tool/;

/** An audit over a fake clock and a pane that the test sets. */
function world(machine = "hq") {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  let pane = "working\n";
  class PaneRunner extends StubRunner {
    override async pane() {
      return ok(pane);
    }
  }
  store.insertSession({
    session_id: ENG,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine,
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: clock.now(),
  });
  const ctx: AuditCtx = {
    store,
    config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
    life: { clock, runner: new PaneRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    calls: new TickCalls(clock),
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  return {
    store,
    clock,
    setPane: (text: string) => {
      pane = text;
    },
    /** Moves the clock by `minutes`, then runs one audit pass. */
    pass: async (minutes: number) => {
      clock.advance(minutes * MIN);
      await runAudit({ ...ctx, calls: new TickCalls(clock) });
    },
    stuck: () => {
      // A base without the rule fails here by assertion, not by a missing method.
      expect(typeof store.stuckSessionIds).toBe("function");
      return store.stuckSessionIds().has(ENG);
    },
    // The audit stall of the same session is its own cause: only the stuck rule is read here.
    blockers: () => store.listBlockers().filter((b) => b.cause === "session-stuck"),
    notices: (to: string) => store.messagesOf([to]).filter((m) => NOTICE.test(m.text)),
  };
}

describe("the stuck rule", () => {
  test("a session is stuck at 30 minutes and not at 29", async () => {
    const w = world();
    await w.pass(0);
    await w.pass(29);
    expect(w.stuck()).toBe(false);
    await w.pass(1);
    expect(w.stuck()).toBe(true);
  });

  test("a pane change resets the count", async () => {
    const w = world();
    await w.pass(0);
    await w.pass(20);
    w.setPane("a new line\n");
    await w.pass(0);
    await w.pass(29);
    expect(w.stuck()).toBe(false);
    await w.pass(1);
    expect(w.stuck()).toBe(true);
  });

  test("a running tool resets the count", async () => {
    const w = world();
    w.setPane("running\nesc to interrupt\n");
    await w.pass(0);
    await w.pass(45);
    expect(w.stuck()).toBe(false);
    w.setPane("running\nstill\n");
    await w.pass(0);
    await w.pass(29);
    expect(w.stuck()).toBe(false);
  });

  test("a full disk opens one blocker for the TL and sends no notice", async () => {
    const w = world();
    w.setPane("write failed: No space left on device\n");
    await w.pass(0);
    for (const m of [30, 1, 1]) await w.pass(m);
    // The stuck session of a card is the blocker of its TL: no notice goes to the EM or the TL.
    for (const to of ["em", "tl:p"]) expect(w.notices(to)).toEqual([]);
    expect(w.blockers().length).toBe(1);
    expect(w.blockers()[0]?.owner).toBe("tl:p");
    expect(w.blockers()[0]?.detail).toContain("the disk is full");
    w.setPane("tests are running\n");
    await w.pass(1);
    expect(w.stuck()).toBe(false);
    await w.pass(31);
    expect(w.stuck()).toBe(true);
    // The first blocker stays open until the tick's pass reads the recovery: no second row.
    expect(w.blockers().length).toBe(1);
    expect(w.notices("em")).toEqual([]);
  });
});

describe("the notice names the machine", () => {
  /** One pass of the rule over a pane that stood still for 31 minutes, with a worker that answers `foreign`. */
  async function notice(foreign: { pid: number; command: string }[]) {
    const w = world("vm");
    const now = w.clock.now();
    w.store.saveAuditStall(ENG, {
      paneHash: "h",
      since: now - 31 * MIN,
      readFailed: false,
      busyAt: null,
    });
    const live = async () =>
      ok({
        result: RESULT_OK,
        sessions: [{ session_id: ENG, name: "eng:A-1" }],
        foreign,
        load1: 0,
        cores: 4,
      });
    const status = async () =>
      ok({ result: RUNNING, session_id: ENG, name: "eng:A-1", handle: "h", cwd: "/" });
    const row = w.store.runningSessions();
    // A base without the rule fails here by assertion, not by a load error.
    const mod = await import("../../../src/tick/stuck-session.ts").catch(() => null);
    expect(mod?.markStuckSessions).toBeDefined();
    await mod?.markStuckSessions(
      {
        store: w.store,
        config: Config.parse({}),
        life: {
          clock: w.clock,
          runner: new StubRunner(),
          store: w.store,
          lockDir: tempDir(),
          rolesDir: tempDir(),
        },
        seams: { worker: { live, status } },
      },
      row,
      new Map([[ENG, { hash: "h", lines: ["No space left on device"] }]]),
    );
    return w.blockers()[0]?.detail ?? "";
  }

  test("an idle machine is said to be idle", async () => {
    expect(await notice([])).toContain("The machine vm is idle for the VM stop.");
  });

  test("a machine with outside work is said to stay busy", async () => {
    expect(await notice([{ pid: 7, command: "claude" }])).toContain("stays busy");
  });
});

const provider: ProviderConfig = {
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "vm1",
  account: "a@b.c",
};
const RESULT_OK: "ok" = "ok";
const RUNNING: "running" = "running";
const CLEAN: OutsideReading = { load1: 0.1, tmux_sessions: 0, users: [], agents: [], builds: [] };

/** Two sweeps, 15 minutes apart, on a machine whose only devd session is the Engineer. */
async function sweep(o: { stuck: boolean; reading?: Partial<OutsideReading>; load1?: number }) {
  const w = world("vm");
  if (o.stuck) w.store.appendEvent("tick.session-stuck", { session: ENG });
  w.store.setMachinePower({ machine: "vm", state: "running", changed_at: 0, idle_polls: 0 });
  let stops = 0;
  const prov: MachineProvider = {
    start: async () => ok(undefined),
    stop: async () => {
      stops++;
      return ok(undefined);
    },
    identity: async () => ok({ id: "unused", probe: ["true"] }),
    status: async () => ok({ state: "running", raw: "RUNNING" }),
  };
  for (const minute of [0, 15]) {
    w.clock.advance(START + minute * MIN - w.clock.now() + 20 * MIN);
    await sweepMachines({
      config: {
        machines: { vm: { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, provider } },
        sweep: { idle_minutes: 15 },
      },
      store: w.store,
      clock: w.clock,
      providers: () => prov,
      logger: new MemoryLogger(w.clock),
      worker: {
        live: async () =>
          ok({
            result: RESULT_OK,
            sessions: [{ session_id: ENG, name: "eng:A-1" }],
            foreign: [],
            load1: o.load1 ?? 0.1,
            cores: 4,
          }),
        status: async () =>
          ok({ result: "running", session_id: ENG, name: "eng:A-1", handle: "h", cwd: "/" }),
      },
      outside: { read: async () => ok({ ...CLEAN, ...o.reading }) },
      lockDir: tempDir(),
      warn: () => {},
    });
  }
  return stops;
}

describe("the VM idle stop", () => {
  test("stops a machine whose only session is stuck", async () => {
    expect(await sweep({ stuck: true })).toBe(1);
  });

  test("keeps a machine whose session is not stuck", async () => {
    expect(await sweep({ stuck: false })).toBe(0);
  });

  test("a login, a tmux session or outside load still cancels the stop", async () => {
    expect(await sweep({ stuck: true, reading: { users: ["dev"] } })).toBe(0);
    expect(await sweep({ stuck: true, reading: { tmux_sessions: 1 } })).toBe(0);
    expect(await sweep({ stuck: true, load1: 3 })).toBe(0);
    expect(await sweep({ stuck: true, reading: { load1: 3 } })).toBe(0);
  });
});
