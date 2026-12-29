/** A spawn wakes the one stopped machine that fits, checks it once, and a second spawn reuses it. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { ExecOptions, Transport } from "../../../src/remote/transport.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const provider: ProviderConfig = {
  kind: "gce",
  project: "x",
  zone: "z",
  instance: "i",
  account: "a",
};

/** One stopped machine `w1` with the tool `ocr`; the fake provider and probe record every call. */
function setup(slots: number) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.addMachineNeed("ocr", "install-ocr", "check-ocr", "all", true);
  store.setMachinePower({ machine: "w1", state: "stopped", changed_at: 1, idle_polls: 0 });
  for (const id of ["A-8", "A-9"])
    store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "T",
      description: "tools: ocr\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Works.\n",
      saved_at: 1,
    });
  const calls: string[] = [];
  let awake = false;
  // The machine answers `devd --version` only after the provider started it.
  const transport: Transport = {
    async exec(machine: string, argv: readonly string[], _opts: ExecOptions) {
      if (!awake || argv.join(" ") !== "devd --version")
        return err({ kind: "invalid-request", detail: `${machine} does not answer` });
      return ran(0, TEST_VERSION);
    },
  };
  const worker = {
    ...fakeWorker([
      (req) => startedReply({ session_id: req.attempt, name: "eng:A-9" }),
      (req) => startedReply({ session_id: req.attempt, name: "eng:A-8" }),
    ]),
    needsCheck: async (alias: string, req: { machine_needs: { name: string }[] }) => {
      calls.push(`check ${alias}`);
      return ok<{ result: "ok"; machine_checks: { name: string; has: boolean }[] }>({
        result: "ok",
        machine_checks: req.machine_needs.map((n) => ({ name: n.name, has: true })),
      });
    },
  };
  const runner = new StubRunner();
  runner.start = async () => err({ kind: "start-failed", detail: "no local start expected" });
  const deps: SpawnDeps = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    rolesDir: tempDir(),
    maxEngineers: 4,
    machines: {
      hq: { slots: 4, engineers: false },
      w1: { slots, ssh, provider, repos: { p1: ["/c1"] } },
    },
    transport,
    version: TEST_VERSION,
    worker: {
      ...worker,
      start: async (alias, req) => {
        calls.push(`place ${alias}`);
        return worker.start(alias, req);
      },
    },
    ensure: async (alias) => {
      calls.push(`start ${alias}`);
      awake = true;
      return ok(undefined);
    },
  };
  const spawn = (card: string) =>
    spawnSession(
      {
        target: { role: "engineer", card: LinearId.parse(card) },
        prompt: undefined,
        cwd: tempDir(),
        env: {},
        repo: "/hq/repo",
        project: "p1",
      },
      deps,
    );
  return { calls, spawn, worker, store };
}

test("the only fitting machine is stopped: one start, one check, then the Engineer is placed", async () => {
  const { calls, spawn, worker } = setup(2);
  const res = await spawn("A-9");
  expect(res.ok).toBe(true);
  expect(calls).toEqual(["start w1", "check w1", "place w1"]);
  expect(worker.starts).toHaveLength(1);
});

test("a second spawn while the machine runs reuses it with no new start or check", async () => {
  const { calls, spawn, store, worker } = setup(3);
  expect((await spawn("A-9")).ok).toBe(true);
  expect(calls).toEqual(["start w1", "check w1", "place w1"]);
  const second = await spawn("A-8");
  expect(second.ok).toBe(true);
  // Only the second placement is new.
  expect(calls.slice(3)).toEqual(["place w1"]);
  expect(worker.starts.map((s) => s.alias)).toEqual(["w1", "w1"]);
  expect(calls.filter((c) => c.startsWith("start ") || c.startsWith("check "))).toHaveLength(2);
  expect(store.machineChecks().map((c) => `${c.machine}:${c.name}:${c.has}`)).toEqual([
    "w1:ocr:true",
  ]);
});
