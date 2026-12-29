/**
 * The local stack: HQ with a stub provider, and `devd worker live` answering for two machines,
 * one with a real session and one without. After 3 polls only the empty machine is stopped.
 */
import { describe, expect, test } from "bun:test";
import { ok } from "../../../src/core/result.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import {
  emptyProcDir,
  endProcessesAfterEach,
  hq,
  ID_TMUX,
  MIN,
  runnerFactoryOn,
  startTmux,
} from "../../helpers/live-rig.ts";
import { tmuxTempDir } from "../../helpers/tmp.ts";
import { setup } from "../../helpers/worker-setup.ts";

/**
 * The longest this test can take. The worker's git template is built once for the process,
 * three git calls of 30 s (90 s); then a tmux start (5 s) and two polls that each list one
 * socket (2 x 10 s): 115 s. Cleanup adds 5 s, so the file's budget is 125 s.
 */
const STACK_MS = 115_000;
endProcessesAfterEach(10_000);

describe("the local stack: HQ, a stub provider, and `devd worker live` on each machine", () => {
  test(
    "after 2 polls only the machine with no session is stopped",
    async () => {
      const busyDir = tmuxTempDir();
      await startTmux(busyDir, ID_TMUX);
      const procs = emptyProcDir();
      const machines = new Map([
        ["busy", await setup({ runner: runnerFactoryOn(busyDir, procs) })],
        ["empty", await setup({ runner: runnerFactoryOn(tmuxTempDir(), procs) })],
      ]);
      const transport: Transport = {
        async exec(alias, argv, opts) {
          const m = machines.get(alias);
          if (m === undefined) throw new Error(`no machine ${alias}`);
          const res = await m.cli(argv.slice(1), opts.stdin ?? "");
          return ok({
            pid: 0,
            exitCode: res.code,
            signal: null,
            timedOut: false,
            stdout: res.out,
            stderr: res.err,
            truncated: false,
            durationMs: 0,
          });
        },
      };
      const r = hq(["busy", "empty"], workerClient(transport));
      await r.poll();
      r.clock.advance(10 * MIN);
      await r.poll();
      expect(r.warnings).toEqual([]);
      expect(r.stopped).toEqual(["empty-instance"]);
      expect(r.store.getMachinePower("busy")?.state).toBe("running");
      expect(r.store.getMachinePower("empty")?.state).toBe("stopped");
      const events = r.store.listEvents().filter((e) => e.kind === "machine.stop");
      expect(events.map((e) => e.data.machine)).toEqual(["empty"]);
    },
    STACK_MS,
  );
});
