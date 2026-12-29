/** A running cloud VM that no machine config names, or an idle running machine, wakes the EM. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;
const BASE: Config = {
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
};
const URL = "https://www.googleapis.com/compute/v1/projects/x";

type Vm = { name: string; status: string; zone: string; type: string; labels?: object };
const inst = (v: Vm) => ({
  name: v.name,
  status: v.status,
  zone: `${URL}/zones/${v.zone}`,
  machineType: `${URL}/zones/${v.zone}/machineTypes/${v.type}`,
  ...(v.labels === undefined ? {} : { labels: v.labels }),
});

const machine = (project: string, instance: string): NonNullable<Config["machines"]>[string] => ({
  slots: 1,
  provider: { kind: "gce", project, zone: "us-a", instance, account: "a@x" },
});

async function rig(config: Config, vms: Record<string, Vm[]>) {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const told: string[] = [];
  const gcloud: string[][] = [];
  const logger = new MemoryLogger(clock);
  const state = { fail: false };
  const phases: string[] = [];
  const ctx = (): TickCtx => ({
    config,
    env: { HOME: dir },
    tracker: fakeFactory({}).factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    exec: async (req) => {
      gcloud.push(req.args ?? []);
      const project = req.args?.[req.args.indexOf("--project") + 1] ?? "";
      return ok({
        exitCode: state.fail ? 1 : 0,
        stdout: JSON.stringify((vms[project] ?? []).map(inst)),
        stderr: state.fail ? "denied" : "",
        timedOut: false,
        pid: 1,
        signal: null,
        truncated: false,
        durationMs: 1,
      });
    },
    logger,
    phase: (phase) => phases.push(phase),
    tell: async (argv) => {
      told.push(argv[2] ?? "");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  /** One real tick through `produceRules`, with a fresh context as a new process has. */
  const tick = async () => {
    const rules = await import("../../../src/tick/rules.ts");
    const pass = await import("../../../src/tick/pass.ts");
    await pass.tickProject("p", ctx(), rules.produceRules);
  };
  let n = 0;
  /**
   * The stage alone, in a module instance that no earlier tick used: a fresh specifier loads a
   * new copy of its file, so module state would not survive, as in a new `devd tick` process.
   */
  const freshStage = async () => {
    const mod = await import(`../../../src/tick/orphan-vms.ts?process=${n++}`).catch(() => null);
    expect(mod?.orphanVms).toBeDefined();
    await mod?.orphanVms(ctx(), "p");
  };
  const lists = () => gcloud.filter((a) => a.includes("list")).length;
  return { freshStage, phases, clock, store, tick, told, gcloud, logger, state, lists };
}

describe("unlisted cloud VMs", () => {
  test("a running VM that no machine names is told, with its zone and type", async () => {
    const config: Config = {
      ...BASE,
      sweep: { allow_vms: ["scratch-vm"] },
      machines: {
        one: machine("proj-a", "vm-one"),
        two: machine("proj-b", "vm-two"),
        other: machine("proj-a", "vm-alias"),
      },
    };
    const r = await rig(config, {
      "proj-a": [
        { name: "stray-a", status: "RUNNING", zone: "eu-w1", type: "n2-big" },
        { name: "vm-one", status: "RUNNING", zone: "us-a", type: "e2-s" },
        { name: "vm-alias", status: "RUNNING", zone: "us-a", type: "e2-s" },
        { name: "dead", status: "TERMINATED", zone: "eu-w1", type: "n2-big" },
        { name: "scratch-vm", status: "RUNNING", zone: "eu-w1", type: "n2-big" },
        {
          name: "live",
          status: "RUNNING",
          zone: "eu-w1",
          type: "n2-big",
          labels: { "devd-live-test": "true" },
        },
      ],
      "proj-b": [{ name: "stray-b", status: "RUNNING", zone: "asia-e1", type: "c2-huge" }],
    });
    await r.tick();
    expect(r.told).toHaveLength(2);
    const a = r.told.find((t) => t.includes("stray-a")) ?? "";
    const b = r.told.find((t) => t.includes("stray-b")) ?? "";
    expect(a).toContain("eu-w1");
    expect(a).toContain("n2-big");
    expect(b).toContain("asia-e1");
    expect(b).toContain("c2-huge");
    for (const verb of ["start", "stop", "delete"])
      expect(r.gcloud.some((x) => x.includes(verb))).toBe(false);
    expect(r.gcloud.every((x) => !x.includes("--zones") && !x.includes("--filter"))).toBe(true);
  });

  test("the list runs once per hour and a VM is told once per day, across processes", async () => {
    const config: Config = { ...BASE, machines: { one: machine("proj-a", "vm-one") } };
    const r = await rig(config, {
      "proj-a": [{ name: "stray", status: "RUNNING", zone: "z", type: "t" }],
    });
    await r.freshStage();
    await r.freshStage();
    expect(r.lists()).toBe(1);
    expect(r.told).toHaveLength(1);
    expect(r.store.eventWhere("tick.orphan-vm-listed", { scope: "all" }, "newest")).not.toBeNull();
    expect(r.store.eventWhere("tick.orphan-vm-told", { name: "stray" }, "newest")).not.toBeNull();
    r.clock.advance(2 * HOUR);
    await r.freshStage();
    expect(r.lists()).toBe(2);
    expect(r.told).toHaveLength(1);
    r.clock.advance(DAY);
    await r.freshStage();
    expect(r.lists()).toBe(3);
    expect(r.told).toHaveLength(2);
  });

  test("a failed list sends nothing, stops nothing, logs once and later stages run", async () => {
    const config: Config = {
      ...BASE,
      machines: { one: machine("proj-a", "vm-one") },
    };
    const r = await rig(config, {
      "proj-a": [{ name: "stray", status: "RUNNING", zone: "z", type: "t" }],
    });
    r.state.fail = true;
    await r.tick();
    expect(r.told.some((t) => t.includes("stray"))).toBe(false);
    expect(r.gcloud.some((x) => x.includes("stop"))).toBe(false);
    const lines = r.logger.lines.filter((l) => l.kind === "message" && l.text.includes("failed"));
    expect(lines).toHaveLength(1);
    // A stage after the check, and the whole pass, still ran.
    expect(r.phases.indexOf("ciFailures")).toBeGreaterThan(r.phases.indexOf("orphanVms"));
    expect(r.phases).toContain("orphanVms");
  });
});

describe("idle running machines", () => {
  const idle = (hours: number) => {
    const config: Config = {
      ...BASE,
      sweep: { idle_wake_hours: 6 },
      machines: { box: machine("proj-a", "vm-box") },
    };
    return rig(config, {}).then((r) => {
      r.store.setMachinePower({
        machine: "box",
        state: "running",
        changed_at: NOW - 20 * HOUR,
        idle_polls: 0,
        idle_since: NOW - hours * HOUR,
      });
      return r;
    });
  };

  test("7 hours idle wakes the EM once per day, with no gcloud call for it", async () => {
    const r = await idle(7);
    await r.tick();
    await r.tick();
    expect(r.told.filter((t) => t.includes("box"))).toHaveLength(1);
    expect(r.gcloud.some((x) => x.includes("vm-box"))).toBe(false);
  });

  test("5 hours idle sends no tell", async () => {
    const r = await idle(5);
    await r.tick();
    expect(r.told).toEqual([]);
  });
});
