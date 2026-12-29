import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 100 * HOUR;

type Machine = { name: string; state?: "running" | "stopped"; idleMin?: number };

function rig(machines: Machine[], intervals: Record<string, [number, number][]> = {}) {
  const home = tempDir();
  const devd = join(home, ".devd");
  mkdirSync(devd);
  const listed = Object.fromEntries(
    machines.map((m, i) => [
      m.name,
      {
        slots: 1,
        ssh: { host: `${m.name}.net`, user: "dev", key: "/k" },
        provider: {
          kind: "gce",
          project: `proj-${i}`,
          zone: "z",
          instance: m.name,
          account: "a",
        },
      },
    ]),
  );
  writeFileSync(join(devd, "config.json"), JSON.stringify({ claude_model: "m", machines: listed }));
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(devd, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  for (const m of machines)
    store.setMachinePower({
      machine: m.name,
      state: m.state ?? "running",
      changed_at: 1,
      idle_polls: 0,
      idle_since: m.idleMin === undefined ? null : NOW - m.idleMin * MIN,
    });
  // Longest-ago last: each insert deletes the rows that ended 24 h or more before now.
  for (const [alias, list] of Object.entries(intervals))
    for (const [from, to] of [...list].sort((a, b) => b[1] - a[1]))
      store.addIdleInterval(alias, from, to);
  store.close();
  let out = "";
  const driverCalls: string[] = [];
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify results"),
    runner: never("runner"),
    codeHost: never("code host"),
    git: never("git"),
    readStdin: async () => "",
    version: "7.7.7",
    transport: {
      async exec(machine, argv) {
        driverCalls.push(`transport ${machine} ${argv.join(" ")}`);
        throw new Error("list must not run a command on a machine");
      },
    },
    providers: (config) => {
      driverCalls.push(`provider ${config.instance}`);
      throw new Error("list must not build a provider");
    },
    exec: async () => {
      driverCalls.push("exec");
      throw new Error("list must not run a process");
    },
  };
  const list = async () => {
    const mod = await import("../../../src/cli/machine.ts").catch(() => null);
    expect(mod?.machineCommand).toBeDefined();
    const code = await (mod?.machineCommand ?? (async () => -1))(["list"], deps);
    expect(code).toBe(0);
    return out.split("\n").filter((l) => l !== "");
  };
  return { list, driverCalls };
}

const ago = (min: number) => NOW - min * MIN;

describe("devd machine list idle figures", () => {
  test("a running machine prints idle now and the stored 24 h minutes", async () => {
    const r = rig([{ name: "w1", idleMin: 40 }], { w1: [[ago(100), ago(45)]] });
    const lines = await r.list();
    expect(lines[0]).toContain("idle now 40 min");
    expect(lines[0]).toContain("idle 24h 55 min");
  });

  test("an empty idle_since prints idle now 0 and the stored total", async () => {
    const r = rig([{ name: "w1" }], { w1: [[ago(60), ago(30)]] });
    const [line] = await r.list();
    expect(line).toContain("idle now 0 min");
    expect(line).toContain("idle 24h 30 min");
  });

  test("IDLE>4h shows above 240 min only", async () => {
    const cases: [number, boolean][] = [
      [241, true],
      [240, false],
      [239, false],
    ];
    for (const [min, flagged] of cases) {
      const [line] = await rig([{ name: "w1", idleMin: min }]).list();
      expect(line).toContain(`idle now ${min} min`);
      expect(line?.includes("IDLE>4h")).toBe(flagged);
    }
  });

  test("a stopped machine prints its state only; each running one its own figures", async () => {
    const r = rig([{ name: "a" }, { name: "b" }, { name: "c", state: "stopped" }], {
      a: [[ago(30), ago(20)]],
      b: [[ago(60), ago(40)]],
      c: [[ago(60), ago(40)]],
    });
    const lines = await r.list();
    expect(r.driverCalls).toEqual([]);
    expect(lines[0]).toContain("idle 24h 10 min");
    expect(lines[1]).toContain("idle 24h 20 min");
    expect(lines[2]).toContain("stopped");
    expect(lines[2]).not.toContain("idle now");
    expect(lines[2]).not.toContain("idle 24h");
  });

  test("only the part of an interval inside the window counts, rounded down once", async () => {
    const r = rig([{ name: "w1" }], {
      w1: [
        [ago(25 * 60 + 30), ago(25 * 60)],
        [ago(24 * 60 + 10), ago(23 * 60 + 50)],
        [ago(1) - 90_000, ago(1)],
      ],
    });
    expect((await r.list())[0]).toContain("idle 24h 11 min");
  });

  test("two 30 s intervals print 1 min, not 0", async () => {
    const r = rig([{ name: "w1" }], {
      w1: [
        [ago(10), ago(10) + 30_000],
        [ago(5), ago(5) + 30_000],
      ],
    });
    expect((await r.list())[0]).toContain("idle 24h 1 min");
  });

  test("no stored intervals print idle 24h 0 min", async () => {
    expect((await rig([{ name: "w1" }]).list())[0]).toContain("idle 24h 0 min");
  });

  test("the list code imports no stop, resume or delete module and reads only", () => {
    const text = readFileSync(join(import.meta.dir, "../../../src/cli/machine.ts"), "utf8");
    const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(text).map((i) => i.path);
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) expect(spec).not.toMatch(/(stop|resume|delete)/i);
  });
});
