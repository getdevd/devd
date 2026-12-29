import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { createReach, type ReachDeps } from "../../../src/machines/reach.ts";

test("a gce machine that is not on tailscale gets no tailscale call", async () => {
  const clock = new FakeClock(1_000_000);
  const calls: string[] = [];
  const exec = async (req: RunRequest) => {
    calls.push(req.cmd);
    return ok({
      pid: 1,
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      truncated: false,
      durationMs: 1,
    });
  };
  const machines: ReachDeps["machines"] = {
    vm: {
      slots: 1,
      ssh: { host: "vm.net", user: "dev", key: "/k" },
      provider: { kind: "gce", project: "p", zone: "z", instance: "i", account: "a" },
    },
  };
  const reach = createReach({ machines, clock, logger: new MemoryLogger(clock), exec });
  await reach.begin().read("vm");
  expect(calls).toEqual(["gcloud"]);
});
