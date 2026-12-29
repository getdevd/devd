import type { FollowupDropResult, FollowupRow } from "./store.ts";

/**
 * Where a command keeps follow-ups: HQ's store on a worker, the local store on HQ. A failed
 * call throws an Error that names the op; nothing is written locally on a worker.
 */
export type FollowupLedger = {
  add(connection: string, card: string, text: string): Promise<number>;
  list(q: {
    readonly connection: string;
    readonly card?: string | undefined;
    readonly openOnly?: boolean | undefined;
  }): Promise<FollowupRow[]>;
  drop(connection: string, id: number, reason: string): Promise<FollowupDropResult>;
};
