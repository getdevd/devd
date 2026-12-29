/**
 * A separate devd process for reach-hold-processes.test.ts: one `live` call to worker `a`
 * on the devd home in argv, at the clock time in argv, whose ssh exits 255 before the marker.
 */
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { machineTransport } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";

const [home, at] = process.argv.slice(2);
if (home === undefined || at === undefined) throw new Error("usage: <home> <now ms>");
const clock = new FakeClock(Number(at));
const transport = machineTransport({
  machines: () => ({ a: { ssh: { host: "a.tail.net", user: "dev", key: "/k" } } }),
  home,
  clock,
  logger: new MemoryLogger(clock),
  exec: async () =>
    ok({
      pid: 1,
      exitCode: 255,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "ssh: no route\n",
      truncated: false,
      durationMs: 1,
    }),
});
await workerClient(transport).live("a");
