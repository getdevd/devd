import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import type { FollowupLedger } from "../core/followup-ledger.ts";
import { FollowupRow, type Store } from "../core/store.ts";
import type { CliDeps } from "./deps.ts";
import { type HqCall, hqCallOf, hqStore } from "./hq-call.ts";
import { DropFollowupOutput, HQ_OPS } from "./hq-ops.ts";

function localFollowups(store: Store): FollowupLedger {
  return {
    add: async (connection, card, text) => store.addFollowup(connection, card, text),
    list: async (q) => store.listFollowups(q),
    drop: async (connection, id, reason) => store.dropFollowup(connection, id, reason),
  };
}

function hqFollowups(call: HqCall, clock: Clock): FollowupLedger {
  const run = async (name: string, input: unknown): Promise<unknown> => {
    const res = await hqStore(call, clock, HQ_OPS, name, input);
    if (!res.ok) throw new Error(`${name}: ${res.error.message}`);
    return res.value;
  };
  return {
    // One request id for this call: every retry of the op carries it.
    add: async (connection, card, text) => {
      const out = await run("addFollowup", {
        connection,
        card,
        text,
        request_id: crypto.randomUUID(),
      });
      return z.strictObject({ id: z.number().int() }).parse(out).id;
    },
    list: async (q) =>
      z.array(FollowupRow).parse(
        await run("listFollowups", {
          connection: q.connection,
          ...(q.card === undefined ? {} : { card: q.card }),
          ...(q.openOnly === undefined ? {} : { openOnly: q.openOnly }),
        }),
      ),
    drop: async (connection, id, reason) =>
      DropFollowupOutput.parse(await run("dropFollowup", { connection, id, reason })),
  };
}

/** The ledger a command uses: HQ's when `hqCallOf` is set, else the local store. */
export function followupsOf(deps: CliDeps, store: Store): FollowupLedger {
  const call = hqCallOf(deps);
  return call === null ? localFollowups(store) : hqFollowups(call, deps.clock);
}
