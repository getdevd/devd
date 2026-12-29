/** The tick stops a reported cloud VM that carries `devd-safe-to-stop=true`, and never deletes. */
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
const URL = "https://www.googleapis.com/compute/v1/projects/x";
const SAFE = { "devd-safe-to-stop": "true" };

const base = (allow?: string[]): Config => ({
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
    one: {
      slots: 1,
      provider: { kind: "gce", project: "proj", zone: "us-a", instance: "named", account: "a@x" },
    },
  },
  ...(allow === undefined ? {} : { sweep: { allow_vms: allow } }),
});

type Vm = { name: string; status: string; zone: string; labels?: object };
const inst = (v: Vm) => ({
  name: v.name,
  status: v.status,
  zone: `${URL}/zones/${v.zone}`,
  machineType: `${URL}/zones/${v.zone}/machineTypes/t`,
  ...(v.labels === undefined ? {} : { labels: v.labels }),
});

function rig(config: Config, vms: Vm[]) {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const log: string[] = [];
  const gcloud: string[][] = [];
  const logger = new MemoryLogger(clock);
  const state = { failStop: false };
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
      const args = req.args ?? [];
      gcloud.push(args);
      log.push(`gcloud ${args[2]}`);
      const stop = args[2] === "stop";
      const failed = stop && state.failStop;
      return ok({
        exitCode: failed ? 1 : 0,
        stdout: stop ? "[]" : JSON.stringify(vms.map(inst)),
        stderr: failed ? "denied" : "",
        timedOut: false,
        pid: 1,
        signal: null,
        truncated: false,
        durationMs: 1,
      });
    },
    logger,
    phase: () => {},
    tell: async (argv) => {
      log.push(`tell ${argv[2] ?? ""}`);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  const tick = async () => {
    const rules = await import("../../../src/tick/rules.ts");
    const pass = await import("../../../src/tick/pass.ts");
    await pass.tickProject("p", ctx(), rules.produceRules);
  };
  const stops = () => gcloud.filter((a) => a[2] === "stop");
  return { tick, log, gcloud, logger, store, clock, state, stops };
}

describe("labeled safe-to-stop VMs", () => {
  test("a reported labeled VM is stopped, recorded and told after the stop", async () => {
    const r = rig(base(), [{ name: "stray", status: "RUNNING", zone: "eu-w1", labels: SAFE }]);
    await r.tick();
    expect(r.stops()).toHaveLength(1);
    const stop = r.stops()[0] ?? [];
    expect(stop[stop.indexOf("stop") + 1]).toBe("stray");
    expect(stop[stop.indexOf("--zone") + 1]).toBe("eu-w1");
    const ev = r.store.eventWhere("tick.orphan-vm-stopped", { name: "stray" }, "newest");
    expect(ev).not.toBeNull();
    expect(JSON.stringify(ev)).toContain("eu-w1");
    const tells = r.log.filter((l) => l.startsWith("tell"));
    expect(tells).toHaveLength(1);
    expect(r.log.indexOf(tells[0] ?? "")).toBeGreaterThan(r.log.indexOf("gcloud stop"));
    expect(tells[0]).toContain("stray");
  });

  test("only a reported VM is stopped; others get the wake or nothing, and no call deletes", async () => {
    const r = rig(base(["other-name"]), [
      { name: "scratch-vm", status: "RUNNING", zone: "z", labels: SAFE },
      { name: "named", status: "RUNNING", zone: "z", labels: SAFE },
      { name: "live", status: "RUNNING", zone: "z", labels: { ...SAFE, "devd-live-test": "true" } },
      { name: "dead", status: "TERMINATED", zone: "z", labels: SAFE },
      { name: "going", status: "STOPPING", zone: "z", labels: SAFE },
      { name: "nolabel", status: "RUNNING", zone: "z" },
      {
        name: "labelfalse",
        status: "RUNNING",
        zone: "z",
        labels: { "devd-safe-to-stop": "false" },
      },
      { name: "other-name", status: "RUNNING", zone: "z", labels: SAFE },
    ]);
    // `other-name` is allowed; `scratch-vm` is not, as the allow-list replaced the default.
    await r.tick();
    expect(r.stops().map((a) => a[a.indexOf("stop") + 1])).toEqual(["scratch-vm"]);
    const wakes = r.log.filter((l) => l.startsWith("tell")).join("\n");
    expect(wakes).toContain("nolabel");
    expect(wakes).toContain("cloud VM labelfalse runs");
    expect(r.log.filter((l) => l.startsWith("tell"))).toHaveLength(3);
    expect(r.gcloud.every((a) => a[2] === "list" || a[2] === "stop")).toBe(true);
  });

  test("a failed stop is logged and told once per day", async () => {
    const r = rig(base(), [{ name: "stray", status: "RUNNING", zone: "z", labels: SAFE }]);
    r.state.failStop = true;
    const lines = () =>
      r.logger.lines.filter((l) => l.kind === "message" && l.text.includes("stopping stray"));
    const tells = () => r.log.filter((l) => l.startsWith("tell")).length;
    await r.tick();
    expect(lines()).toHaveLength(1);
    expect(tells()).toBe(1);
    r.clock.advance(2 * HOUR);
    await r.tick();
    expect(tells()).toBe(1);
    r.clock.advance(DAY);
    await r.tick();
    expect(tells()).toBe(2);
  });
});
