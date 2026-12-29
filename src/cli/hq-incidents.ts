import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { BaseRedRow } from "../core/store.ts";
import type { IncidentLedger } from "../tick/base-red.ts";
import { type HqCall, hqStore } from "./hq-call.ts";
import { HQ_OPS } from "./hq-ops.ts";

/**
 * The incident ledger of a worker: each call runs the op of the same name on HQ's store.
 * A failure throws with HQ's reason; it never turns into an empty answer.
 */
export function hqIncidents(call: HqCall, clock: Clock): IncidentLedger {
  const ask = async (name: string, input: unknown): Promise<unknown> => {
    const res = await hqStore(call, clock, HQ_OPS, name, input);
    if (!res.ok) throw new Error(res.error.message);
    return res.value;
  };
  return {
    row: async (repo, check) =>
      BaseRedRow.nullable().parse(await ask("baseRedRow", { repo, check })),
    openRows: async (repo) => z.array(BaseRedRow).parse(await ask("baseRedOpenRows", { repo })),
    open: async (repo, commit, check, evidence, tail) => {
      await ask("baseRedOpen", { repo, commit, check, evidence, tail: tail ?? "" });
    },
    repairCard: async (repo) =>
      z
        .string()
        .nullable()
        .parse(await ask("baseRedRepair", { repo })),
    flaky: async (repo, commit, file, first, second) => {
      await ask("baseRedFlaky", { repo, commit, file, first, second });
    },
    timeout: async (repo, commit, ids) => {
      await ask("baseRedTimeout", { repo, commit, ids: [...ids] });
    },
  };
}
