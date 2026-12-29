import type { Store } from "./store.ts";

type JSONType = Parameters<Store["appendEvent"]>[1][string];

/**
 * Where a command writes its log events. On HQ, and on a machine with no `hq` in its
 * config, this is the local store. On a worker it is HQ's store. Await every call.
 */
export type EventSink = {
  append(kind: string, data: Record<string, JSONType>): void | Promise<void>;
};

/** The sink over the local store. It keeps `appendEvent` as it is, including what it throws. */
export function localSink(store: Pick<Store, "appendEvent">): EventSink {
  return {
    append: (kind, data) => {
      store.appendEvent(kind, data);
    },
  };
}
