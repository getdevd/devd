import { ok } from "../../src/core/result.ts";
import type { WorkerClient } from "../../src/remote/worker.ts";

/** A worker client whose box has room: its live reply reports 0 of 99 slots in use. */
export const roomyWorker: Pick<WorkerClient, "live" | "stopUnit"> = {
  live: async () =>
    ok({
      result: "ok",
      sessions: [],
      foreign: [],
      load1: 0.1,
      cores: 4,
      box: { n: 0, cap: 99 },
    }),
  stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
};
