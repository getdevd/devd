import { z } from "zod";
import { type NeedLedger, storeNeeds } from "../core/needs.ts";
import { NeedRow, type Store } from "../core/store.ts";
import type { CliDeps } from "./deps.ts";
import { hqCallOf, hqStore } from "./hq-call.ts";
import { HQ_OPS } from "./hq-ops.ts";

/** The ledger a command uses: HQ's store on a worker, the local store on HQ. */
export function needsOf(deps: CliDeps, store: Store): NeedLedger {
  const call = hqCallOf(deps);
  if (call === null) return storeNeeds(store);
  const run = async (name: string, input: unknown): Promise<unknown> => {
    const res = await hqStore(call, deps.clock, HQ_OPS, name, input);
    if (!res.ok) throw new Error(`${name}: ${res.error.message}`);
    return res.value;
  };
  return {
    add: async (repo, name, install, check) => {
      await run("addNeed", { repo, name, install, check });
    },
    list: async (repo) => z.array(NeedRow).parse(await run("listNeeds", { repo })),
    setStatus: async (repo, name, status) =>
      z
        .strictObject({ found: z.boolean() })
        .parse(await run("setNeedStatus", { repo, name, status })).found,
    addMachine: async (name, install, check, machines, sudo) => {
      await run("addMachineNeed", { name, install, check, machines, sudo });
    },
  };
}
