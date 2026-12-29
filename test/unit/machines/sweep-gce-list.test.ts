import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { gceProvider } from "../../../src/machines/gce.ts";
import { providerFor } from "../../../src/machines/provider.ts";
import { type SweepDeps, sweepMachines } from "../../../src/machines/sweep.ts";
import type { ProviderFactory } from "../../../src/machines/types.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const gce = (instance: string, zone = "z"): ProviderConfig => ({
  kind: "gce",
  project: "p",
  zone,
  instance,
  account: "a@b.c",
});

/** The cloud status of each instance. */
const CLOUD: Record<string, string> = {
  "example-vm-2": "RUNNING",
  "example-vm-3": "TERMINATED",
  "example-vm-4": "STOPPING",
  "example-vm-5": "RUNNING",
  "example-vm-6": "TERMINATED",
};
const ALIASES = Object.keys(CLOUD);

type ListAnswer = "all" | "missing-example-vm-4" | "fail" | "timeout" | "not-json" | "no-status";

function listReply(answer: ListAnswer, names: string[]): Result<RunOutput, RunError> {
  // An order different from the configured one.
  const rows = [...names]
    .reverse()
    .filter((n) => answer !== "missing-example-vm-4" || n !== "example-vm-4")
    .map((name) => ({ name, status: CLOUD[name], zone: "z", id: `id-${name}` }));
  switch (answer) {
    case "fail":
      return ran(1, "", "ERROR: boom");
    case "timeout":
      return ok({ ...ran(0).value, timedOut: true, exitCode: null });
    case "not-json":
      return ran(0, "Listed 0 items.");
    case "no-status":
      return ran(0, JSON.stringify(rows.map(({ name }) => ({ name }))));
    default:
      return ran(0, JSON.stringify(rows));
  }
}

function rig(opts: {
  providers: ProviderFactory;
  list?: ListAnswer;
  zones?: Record<string, string>;
}) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  // example-vm-2 is idle past its grace and is stopped; the others need no stop.
  store.setMachinePower({
    machine: "example-vm-2",
    state: "running",
    changed_at: 0,
    idle_polls: 5,
    idle_since: 0,
  });
  store.setMachinePower({
    machine: "example-vm-3",
    state: "running",
    changed_at: 0,
    idle_polls: 0,
    idle_since: null,
  });
  store.setMachinePower({
    machine: "example-vm-6",
    state: "stopped",
    changed_at: 0,
    idle_polls: 0,
    idle_since: null,
  });
  clock.advance(30 * MIN);
  const calls: string[] = [];
  const exec = async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
    const args = req.args ?? [];
    const verb = args[2] ?? "";
    if (verb === "list") {
      const filter = args[args.indexOf("--filter") + 1] ?? "";
      const names = filter.replace(/^name=\(|\)$/g, "").split(" ");
      calls.push(`list ${args[args.indexOf("--zones") + 1]} ${names.join(",")}`);
      return listReply(opts.list ?? "all", names);
    }
    const instance = args[3] ?? "";
    calls.push(`${verb} ${instance}`);
    if (verb === "describe") return ran(0, JSON.stringify({ status: CLOUD[instance] }));
    return ran(0);
  };
  const machines = Object.fromEntries(
    ALIASES.map((a) => [a, { slots: 1, ssh: SSH, provider: gce(a, opts.zones?.[a]) }]),
  );
  const warnings: string[] = [];
  const deps: SweepDeps = {
    config: { machines, sweep: { idle_minutes: 1 } },
    store,
    clock,
    providers: opts.providers,
    logger: new MemoryLogger(clock),
    exec,
    worker: {
      async live() {
        return ok({ result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 });
      },
      async status() {
        return err({ kind: "no-answer", detail: "no answer" });
      },
    },
    lockDir: tempDir(),
    warn: (line) => warnings.push(line),
  };
  const result = () => ({
    power: store.listMachinePower().map(({ machine, state, idle_polls, idle_since }) => ({
      machine,
      state,
      idle_polls,
      idle_since,
    })),
    events: store.listEvents().map((e) => ({ kind: e.kind, data: e.data })),
    actions: calls.filter((c) => !c.startsWith("list ") && !c.startsWith("describe ")),
    warnings,
  });
  return { deps, calls, result };
}

/** Today's sweep: one `describe` per machine, as a factory with no batch read gives. */
const perMachine: ProviderFactory = (config, deps) => gceProvider(config, deps);

async function today() {
  const r = rig({ providers: perMachine });
  await sweepMachines(r.deps);
  expect(r.calls.filter((c) => c.startsWith("describe ")).length).toBe(5);
  return r.result();
}

describe("the sweep lists GCE statuses", () => {
  test("one group makes one list call, no describe, and today's result", async () => {
    const expected = await today();
    expect(expected.actions).toEqual(["stop example-vm-2"]);
    const r = rig({ providers: providerFor });
    await sweepMachines(r.deps);
    expect(r.calls.filter((c) => c.startsWith("list "))).toEqual([
      "list z example-vm-2,example-vm-3,example-vm-4,example-vm-5,example-vm-6",
    ]);
    expect(r.calls.filter((c) => c.startsWith("describe "))).toEqual([]);
    expect(r.result()).toEqual(expected);
  });

  test("two zones make two list calls", async () => {
    const zones = { "example-vm-5": "y", "example-vm-6": "y" };
    const r = rig({ providers: providerFor, zones });
    await sweepMachines(r.deps);
    expect(r.calls.filter((c) => c.startsWith("list ")).sort()).toEqual([
      "list y example-vm-5,example-vm-6",
      "list z example-vm-2,example-vm-3,example-vm-4",
    ]);
    expect(r.calls.filter((c) => c.startsWith("describe "))).toEqual([]);
    expect(r.result()).toEqual(await today());
  });

  test("an instance left out of the list gets one describe", async () => {
    const r = rig({ providers: providerFor, list: "missing-example-vm-4" });
    await sweepMachines(r.deps);
    expect(r.calls.filter((c) => c.startsWith("list ")).length).toBe(1);
    expect(r.calls.filter((c) => c.startsWith("describe "))).toEqual(["describe example-vm-4"]);
    expect(r.result()).toEqual(await today());
  });

  const failed: ListAnswer[] = ["fail", "timeout", "not-json", "no-status"];
  for (const answer of failed) {
    test(`a list that gives ${answer} gives each machine of the group one describe`, async () => {
      const zones = { "example-vm-5": "y", "example-vm-6": "y" };
      const r = rig({ providers: providerFor, list: answer, zones });
      await sweepMachines(r.deps);
      expect(r.calls.filter((c) => c.startsWith("list ")).length).toBe(2);
      expect(r.calls.filter((c) => c.startsWith("describe ")).sort()).toEqual(
        ALIASES.map((a) => `describe ${a}`),
      );
      expect(r.result()).toEqual(await today());
    });
  }
});
