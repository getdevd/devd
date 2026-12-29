import type { Store } from "../../src/core/store.ts";

/** The stores that a test gave the real scope check. */
export const strictStores = new WeakSet<Store>();

/** Gives the store the real scope check: only a card that its last read showed in scope is in it. */
export function strictScope<T extends Store>(store: T): T {
  strictStores.add(store);
  return store;
}
