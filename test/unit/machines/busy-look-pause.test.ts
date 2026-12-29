import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const START = 1_000 * MIN;
const provider: ProviderConfig = {
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "vm1",
  account: "a@b.c",
};
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };

const RESULT_OK: "ok" = "ok";
type Answer = "busy" | "idle" | "fail";

function rig(opts: { idleMinutes?: number; answer: (minute: number) => Answer }) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  let stops = 0;
  let looks = 0;
  const prov: MachineProvider = {
    async start() {
      return ok(undefined);
    },
    async stop() {
      stops++;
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
  const sweep = (extra: object = {}) =>
    sweepMachines({
      config: {
        machines: { vm: { slots: 1, ssh: SSH, provider, repos: { p1: ["/r"] } } },
        connections: {},
        sweep: { idle_minutes: opts.idleMinutes ?? 30 },
      },
      store,
      clock,
      providers: () => prov,
      logger,
      worker: {
        async live() {
          looks++;
          const a = opts.answer((clock.now() - START) / MIN);
          if (a === "fail") return err({ kind: "no-answer", detail: "no answer" });
          return ok({
            result: RESULT_OK,
            sessions: a === "busy" ? [{ session_id: "s1", name: "eng:X-1" }] : [],
            foreign: [],
            load1: 0.1,
            cores: 4,
          });
        },
        async status() {
          return err({ kind: "no-answer", detail: "no answer" });
        },
      },
      lockDir: tempDir(),
      warn: () => {},
      ...extra,
    });
  const at = async (minute: number, extra: object = {}) => {
    clock.advance(START + minute * MIN - clock.now());
    await sweep(extra);
  };
  store.setMachinePower({
    machine: "vm",
    state: "running",
    changed_at: START - 60 * MIN,
    idle_polls: 0,
  });
  return { clock, store, at, looks: () => looks, stops: () => stops, logger };
}

describe("the pause after a busy look", () => {
  test("a busy worker is looked at again after 5 minutes", async () => {
    const r = rig({ answer: () => "busy" });
    const seen: number[] = [];
    for (let m = 0; m <= 10; m++) {
      const before = r.looks();
      await r.at(m);
      if (r.looks() > before) seen.push(m);
    }
    expect(seen).toEqual([0, 5, 10]);
  });

  test("a failed look and an idle look set no pause", async () => {
    const failing = rig({ answer: () => "fail" });
    for (let m = 0; m < 5; m++) await failing.at(m);
    expect(failing.looks()).toBe(5);
    expect(failing.store.getMachinePower("vm")?.busy_at ?? null).toBeNull();

    const idle = rig({ answer: () => "idle" });
    for (let m = 0; m < 5; m++) await idle.at(m);
    expect(idle.looks()).toBe(5);
  });

  test("with idle_minutes 6 the pause is 2 minutes", async () => {
    const r = rig({ idleMinutes: 6, answer: () => "busy" });
    const seen: number[] = [];
    for (let m = 0; m <= 5; m++) {
      const before = r.looks();
      await r.at(m);
      if (r.looks() > before) seen.push(m);
    }
    expect(seen).toEqual([0, 2, 4]);
  });

  test("an idle look clears the pause", async () => {
    const r = rig({ answer: (m) => (m === 0 ? "busy" : "idle") });
    await r.at(0);
    expect(r.store.getMachinePower("vm")?.busy_at).toBe(START);
    await r.at(5);
    expect(r.store.getMachinePower("vm")?.busy_at ?? null).toBeNull();
  });
});

describe("the pause and the stop", () => {
  test("busy at 0 and idle from 1 on stops between minute 31 and 36", async () => {
    const r = rig({ answer: (m) => (m === 0 ? "busy" : "idle") });
    let stoppedAt: number | null = null;
    for (let m = 0; m <= 40 && stoppedAt === null; m++) {
      await r.at(m);
      if (r.stops() > 0) stoppedAt = m;
    }
    // The first look after the pause is at minute 5, so the idle time starts there.
    expect(stoppedAt).not.toBeNull();
    expect(stoppedAt).toBeGreaterThanOrEqual(31);
    expect(stoppedAt).toBeLessThanOrEqual(36);
  });

  test("a worker that is busy again at minute 20 is not stopped", async () => {
    const r = rig({ answer: (m) => (m === 0 || m >= 20 ? "busy" : "idle") });
    for (let m = 0; m <= 60; m++) await r.at(m);
    expect(r.stops()).toBe(0);
  });

  test("during the pause a session whose unit ended is marked gone", async () => {
    const r = rig({ answer: () => "busy" });
    await r.at(0);
    const id = "00000000-0000-4000-8000-000000000001";
    insertOpen(r.store, {
      session_id: id,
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
    const runner = createClaudeRunner({
      clock: r.clock,
      logger: r.logger,
      lockDir: tempDir(),
      procDir: tempDir(),
      model: "m",
      env: { HOME: tempDir() },
      sandbox: { passed: false },
      exec: async (req: RunRequest) =>
        req.cmd === "tmux"
          ? out({ exitCode: 1, stderr: "no server running on /run/tmux/default\n" })
          : out({ stdout: "active\n" }),
    });
    const before = r.looks();
    await r.at(2, { runnerFor: () => runner });
    expect(r.looks()).toBe(before);
    expect(r.store.getSession(id)?.status).toBe("gone");
  });
});
