import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { sweepIdleMachines } from "../../../src/cli/poll.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T = 100 * 24 * 60 * 60_000;
const ID = "00000000-0000-4000-8000-000000000001";

const CONFIG = {
  claude_model: "m",
  hq: { host: "hq.tail.net", user: "dev", key: "/keys/id" },
  sweep: { idle_minutes: 1 },
  machines: {
    vm: {
      slots: 1,
      ssh: { host: "vm.tail.net", user: "dev", key: "/keys/id" },
      provider: { kind: "gce", project: "p", zone: "z", instance: "vm1", account: "a@b.c" },
    },
  },
};

describe("devd poll marks a dead row gone", () => {
  test("a worker status reaches the sweep through the poll wiring", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
    const dbPath = join(home, ".devd", "devd.db");
    const clock = new FakeClock(T);
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    s.value.setMachinePower({
      machine: "vm",
      state: "running",
      changed_at: 0,
      idle_polls: 0,
      idle_since: null,
    });
    s.value.insertSession({
      session_id: ID,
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
    const { factory } = fakeFactory({});
    // The worker's stop reply holds no handle or cwd, and its schema refuses extra keys.
    const transport = routedTransport((call) =>
      ran(
        0,
        call.argv.includes("stop")
          ? `{"result":"stopped","session_id":"${ID}","name":"eng:A-1"}`
          : `{"result":"stopped","session_id":"${ID}","name":"eng:A-1","handle":"unit","cwd":"/r"}`,
      ),
    );
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: (c) => (c === "claude" ? "/bin/claude" : null),
      probe: fakeProbe(),
      tracker: factory,
      reviewer: () => {
        throw new Error("a poll never reaches a reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => new StubRunner(),
      git: gitRunner,
      codeHost: () => {
        throw new Error("a poll never ships");
      },
      readStdin: async () => "",
      providers: fakeProviders({ vm1: "running" }).factory,
      transport,
    };
    const run = sweepIdleMachines(Config.parse(CONFIG), join(home, ".devd"), s.value, deps);
    let over = false;
    const finished = run.finally(() => {
      over = true;
    });
    for (let i = 0; i < 100 && !over; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      clock.advance(5_000);
    }
    if (!over) throw new Error("sweep did not settle");
    await finished;
    expect(s.value.getSession(ID)?.status).toBe("gone");
    expect(transport.calls.filter((c) => c.argv.includes("status")).length).toBeGreaterThanOrEqual(
      2,
    );
    s.value.close();
  });
});
