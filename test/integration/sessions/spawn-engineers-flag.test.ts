import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { VERSION } from "../../../src/core/version.ts";
import { type SpawnRequest, spawnSession } from "../../../src/sessions/spawn.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { fakeWorker } from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Every spawn here ends in a refusal or a fake runner; none waits on a real deadline.
setDefaultTimeout(10_000);

const ssh = { host: "h", user: "u", key: "/k" };
const w = () => ({ slots: 1, ssh, repos: { p1: ["/r/1"] } });

function engineer(n: number, machine: string): NewSession {
  return {
    session_id: `00000000-0000-4000-8000-00000000000${n}`,
    name: `eng:A-${n}`,
    role: "engineer",
    card_id: `A-${n}`,
    project: "p1",
    machine,
    runtime: "claude",
    handle: `devd-session-${n}`,
    cwd: `/r/1/.devd/worktrees/A-${n}`,
    status: "running",
    started_at: 7_000,
  };
}

function storeWith(running: NewSession[]): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const row of running) opened.value.insertSession(row);
  return opened.value;
}

describe("spawnSession with a machine list", () => {
  function rig(machines: Config["machines"], running: NewSession[]) {
    const clock = new FakeClock(5_000);
    const store = storeWith(running);
    const runner = new FakeSessionRunner(async () => {
      throw new Error("no devd call is expected");
    });
    const worker = fakeWorker([]);
    const spawn = (target: SpawnRequest["target"], noHq = false) =>
      spawnSession(
        {
          target,
          prompt: undefined,
          cwd: tempDir(),
          env: {},
          repo: "/hq/repo",
          project: "p1",
          noHq,
        },
        {
          store,
          runner,
          clock,
          logger: new MemoryLogger(clock),
          lockDir: tempDir(),
          rolesDir: tempDir(),
          machines,
          transport: fakeTransport([
            { machine: "w1", argv: ["devd", "--version"], result: ran(0, VERSION) },
          ]),
          worker,
        },
      );
    return { store, runner, worker, spawn };
  }
  const card = LinearId.parse("A-9");
  const engineerTarget: SpawnRequest["target"] = { role: "engineer", card };
  const refused = (res: Awaited<ReturnType<ReturnType<typeof rig>["spawn"]>>) =>
    !res.ok && res.error.kind === "limit" ? res.error.refusal : null;

  test("hq default and w1 full: refused, no row and no start anywhere", async () => {
    const r = rig({ hq: { slots: 4 }, w1: w() }, [engineer(1, "w1")]);
    const refusal = refused(await r.spawn(engineerTarget));
    expect(refusal?.code).toBe("no-free-machine");
    expect(refusal?.detail.startsWith("no machine has a free slot")).toBe(true);
    expect(r.store.listSessions()).toHaveLength(1);
    expect(r.runner.specs).toEqual([]);
    expect(r.worker.starts).toEqual([]);
  });

  test("hq.engineers true and w1 full: --no-hq is refused, no row and no start", async () => {
    const machines = { hq: { slots: 1, engineers: true }, w1: w() };
    const off = rig(machines, [engineer(1, "w1")]);
    expect(refused(await off.spawn(engineerTarget, true))?.code).toBe("no-free-machine");
    expect(off.runner.specs).toEqual([]);
    expect(off.worker.starts).toEqual([]);
    expect(off.store.listSessions()).toHaveLength(1);
  });

  test("the TL starts on hq when hq.engineers is unset", async () => {
    const r = rig({ hq: { slots: 1 }, w1: w() }, []);
    const res = await r.spawn({ role: "tl", project: "p1" });
    expect(res.ok && res.value.address).toBe("hq/tl:p1");
    expect(r.runner.specs).toHaveLength(1);
    expect(r.store.listSessions()[0]?.machine).toBe("hq");
  });
});
