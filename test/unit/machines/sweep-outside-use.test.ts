import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { OutsideReader, OutsideReading } from "../../../src/machines/outside-use.ts";
import { sweepMachines } from "../../../src/machines/sweep.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import type { WorkerCallError } from "../../../src/remote/worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const START = 100 * MIN;
const provider: ProviderConfig = {
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "vm1",
  account: "a@b.c",
};
const RESULT_OK: "ok" = "ok";
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const CLEAN: OutsideReading = { load1: 0.1, tmux_sessions: 0, users: [], agents: [], builds: [] };

async function run(read: OutsideReader) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  let stops = 0;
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
  const warnings: string[] = [];
  store.setMachinePower({
    machine: "vm",
    state: "running",
    changed_at: START - 20 * MIN,
    idle_polls: 0,
  });
  for (const minute of [0, 15]) {
    clock.advance(START + minute * MIN - clock.now());
    await sweepMachines({
      config: {
        machines: { vm: { slots: 1, ssh: SSH, provider } },
        sweep: { idle_minutes: 15 },
      },
      store,
      clock,
      providers: () => prov,
      logger: new MemoryLogger(clock),
      worker: {
        async live() {
          return ok({ result: RESULT_OK, sessions: [], foreign: [], load1: 0.1, cores: 4 });
        },
        async status() {
          return err<WorkerCallError>({ kind: "no-answer", detail: "no answer" });
        },
      },
      outside: { read },
      lockDir: tempDir(),
      warn: (l) => warnings.push(l),
    });
  }
  const cancelled = store.listEvents().filter((e) => e.kind === "machine.stop-cancelled");
  return { stops, warnings, cancelled };
}

describe("pre-stop read", () => {
  const signs: [string, Partial<OutsideReading>, string][] = [
    ["load above the limit", { load1: 2.5 }, "load 2.5 above 2"],
    ["a tmux session", { tmux_sessions: 1 }, "tmux session"],
    ["a logged-in user", { users: ["bob"] }, "logged-in user(s) bob"],
    ["an agent process", { agents: ["claude"] }, "agent process(es) claude"],
    ["a long build process", { builds: ["cargo"] }, "build process(es) cargo"],
  ];
  for (const [name, patch, text] of signs) {
    test(`${name} cancels the stop and names the sign`, async () => {
      const r = await run(async () => ok({ ...CLEAN, ...patch }));
      expect(r.stops).toBe(0);
      expect(r.warnings.join("\n")).toContain(text);
      expect(JSON.stringify(r.cancelled)).toContain(text.split(" ")[0] ?? "");
    });
  }

  test("a clean machine is stopped once", async () => {
    const r = await run(async () => ok(CLEAN));
    expect(r.stops).toBe(1);
    expect(r.cancelled.length).toBe(0);
  });

  test("a failed read cancels the stop and logs the error", async () => {
    const r = await run(async () => err("ssh read failed: unreachable"));
    expect(r.stops).toBe(0);
    expect(r.warnings.join("\n")).toContain("read failed: ssh read failed: unreachable");
  });

  test("parseReading refuses output with no load line", async () => {
    const mod = await import("../../../src/machines/outside-use.ts").catch(() => null);
    expect(mod?.parseReading).toBeDefined();
    const parseReading = mod?.parseReading;
    if (parseReading === undefined) return;
    expect(parseReading("TMUX 0\n").ok).toBe(false);
    const good = parseReading(
      "LOAD 0.5\nTMUX 0\nUSER a\nPROC 900 /usr/bin/make -j4\nPROC 5 make\nPROC 1 claude\nPROC 900 node /x/node_modules/.bin/tsc -b\nPROC 700 npm run build\nPROC 1 node /usr/lib/claude\nPROC 900 node --max-old-space-size 4096 /x/.bin/webpack\nPROC 900 node /srv/app.js /home/u/webpack\nPROC 900 python3 -W ignore -m build\nPROC 900 node -r /x/preload.js /x/.bin/tsc -b\nPROC 900 node /srv/service /home/u/webpack\nPROC 900 python3 --check-hash-based-pycs always -m build\nPROC 900 node service /home/u/webpack\nPROC 900 node --test-reporter spec tsc\nPROC 900 bun --define process.env.X:1 /srv/service /home/u/webpack\nPROC 900 bun --define process.env.X:1 /x/.bin/tsc\nPROC 900 bun --inspect /x/.bin/tsc\n",
    );
    expect(good.ok && good.value.builds).toEqual([
      "make",
      "node",
      "npm",
      "node",
      "python3",
      "node",
      "python3",
      "node",
      "bun",
      "bun",
    ]);
    expect(good.ok && good.value.agents).toEqual(["claude", "node"]);
  });
});
