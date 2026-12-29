/** A configured worker that is stopped with no session gets one notice per episode. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, EscalationLevel } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type SweepDeps, sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { workerRoom } from "../../../src/tick/finish.ts";
import { type FlagWritten, newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const worker = (host: string) => ({
  slots: 2,
  ssh: { host, user: "u", key: "/k" },
  repos: { p: [`/${host}/p`] },
});

function setup() {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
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
    machines: { hq: { slots: 4 }, w1: worker("w1") },
  };
  const { factory } = fakeFactory({ c: new FakeTracker([]) });
  const ctx: SlotCtx = {
    config,
    env: {},
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const read = (state: "running" | "stopped") => {
    clock.advance(60_000);
    store.setMachinePower({
      machine: "w1",
      state,
      changed_at: clock.now(),
      idle_polls: 0,
      idle_since: null,
    });
  };
  const cloud: { state: "running" | "stopped" } = { state: "running" };
  const provider: MachineProvider = {
    start: async () => ok(undefined),
    stop: async () => ok(undefined),
    identity: async () => ok({ id: "unused", probe: ["true"] }),
    status: async () =>
      ok({ state: cloud.state, raw: cloud.state === "stopped" ? "TERMINATED" : "RUNNING" }),
  };
  const sweepDeps: SweepDeps = {
    config: {
      machines: {
        hq: { slots: 4 },
        w1: {
          ...worker("w1"),
          provider: { kind: "gce", project: "p", zone: "z", instance: "i", account: "a@b.c" },
        },
      },
      connections: {},
    },
    store,
    clock,
    providers: () => provider,
    logger: new MemoryLogger(clock),
    worker: {
      live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 4 }),
      status: async () => err({ kind: "no-answer", detail: "no answer" }),
    },
    lockDir: tempDir(),
    warn: () => {},
  };
  const sweep = () => sweepMachines(sweepDeps);
  store.insertSession({
    session_id: "s-em",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "em",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  const told: string[][] = [];
  const levels: EscalationLevel[] = ["tl", "em", "owner"];
  const escalation = {
    to: levels,
    afterTicks: 3,
    noticesPerHour: 1000,
  };
  const ectx = {
    store,
    tell: async (argv: readonly string[], before?: () => void) => {
      before?.();
      told.push([...argv]);
      return { exitCode: 0, stdout: "queued", stderr: "" };
    },
    escalation,
    life: { clock },
    tally: { notices: 0 },
  };
  /** One tick pass of `project`: the rule, then the real escalation; returns the tells to the EM. */
  const tick = async (project = "p") => {
    const mod = await import("../../../src/tick/rules.ts").catch(() => null);
    expect(mod?.stoppedWorkerFlags).toBeDefined();
    const esc = await import("../../../src/tick/escalate.ts").catch(() => null);
    expect(esc?.escalate).toBeDefined();
    if (mod === null || esc === null) throw new Error("module missing");
    const flags: FlagWritten[] = [];
    mod.stoppedWorkerFlags(ctx, project, flags);
    await esc.escalate(project, ectx, flags, () => {});
    store.appendEvent("tick.run", { project, flag_keys: flags.map((f) => f.key) });
    return told.filter((t) => t[1] === "em");
  };
  return { store, ctx, read, clock, sweep, cloud, tick, escalation };
}

describe("stopped worker notice", () => {
  test("a stopped worker with no session sends one notice to the EM that says stopped", async () => {
    const { read, tick } = setup();
    read("stopped");
    const sent = await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[2]).toContain("stopped");
    expect(sent[0]?.[2]).toContain("w1");
  });

  test("the next three sweep reads of the same stopped worker send no second notice", async () => {
    const { store, clock, sweep, cloud, tick } = setup();
    cloud.state = "stopped";
    await sweep();
    expect(await tick()).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      clock.advance(60_000);
      await sweep();
      expect(store.getMachinePower("w1")?.state).toBe("stopped");
      expect(await tick()).toHaveLength(1);
    }
  });

  test("running clears the episode and the next stop sends one new notice", async () => {
    const { read, tick } = setup();
    read("stopped");
    expect(await tick()).toHaveLength(1);
    read("running");
    expect(await tick()).toHaveLength(1);
    read("stopped");
    expect(await tick()).toHaveLength(2);
    expect(await tick()).toHaveLength(2);
  });

  test("a second project does not repeat the notice of the same episode", async () => {
    const { read, tick } = setup();
    read("stopped");
    await tick("p");
    expect(await tick("q")).toHaveLength(1);
  });

  test("a notice held back by the cap goes out once the cap clears", async () => {
    const { read, tick, escalation } = setup();
    read("stopped");
    escalation.noticesPerHour = 0;
    expect(await tick()).toHaveLength(0);
    escalation.noticesPerHour = 1000;
    expect(await tick()).toHaveLength(1);
    expect(await tick()).toHaveLength(1);
  });

  test("a stopped worker takes no new Engineer and a running one is routed", () => {
    const { ctx, read } = setup();
    read("stopped");
    expect(workerRoom(ctx, "p")).toEqual({ room: 0, free: [] });
    read("running");
    expect(workerRoom(ctx, "p")).toEqual({ room: 2, free: ["w1"] });
  });

  test("a running worker set to take no Engineers adds no room and is never free", () => {
    const { ctx, read } = setup();
    read("running");
    const machines = { ...ctx.config.machines, w2: { ...worker("w2"), engineers: false } };
    const noEngineers = { ...ctx, config: { ...ctx.config, machines } };
    expect(workerRoom(noEngineers, "p")).toEqual({ room: 2, free: ["w1"] });
  });
});
