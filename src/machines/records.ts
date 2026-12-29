import type { Result } from "../core/result.ts";
import {
  describeStoreError,
  type MachinePowerRow,
  type Store,
  type StoreError,
} from "../core/store.ts";

export type PowerRecords = {
  readonly records: readonly MachinePowerRow[];
  /** A line for the user when the records could not be read; null otherwise. */
  readonly note: string | null;
};

/** Reads every recorded power state. A store that will not open or read gives no records. */
export function readPowerRecords(open: () => Result<Store, StoreError>): PowerRecords {
  let opened: Result<Store, StoreError>;
  try {
    opened = open();
  } catch (e) {
    return {
      records: [],
      note: `power records unreadable: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (!opened.ok)
    return {
      records: [],
      note: `power records unreadable: ${describeStoreError(opened.error)}`,
    };
  try {
    return { records: opened.value.listMachinePower(), note: null };
  } catch (e) {
    return {
      records: [],
      note: `power records unreadable: ${e instanceof Error ? e.message : String(e)}`,
    };
  } finally {
    opened.value.close();
  }
}
