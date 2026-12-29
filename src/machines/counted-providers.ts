import type { ProviderFactory } from "./types.ts";

/**
 * `make` with each cloud read counted: `onStatus` runs for each status read of a machine (the
 * one after a failed stop, and the ones of the wait while a machine changes state), `onList`
 * for each list call. The answers are never kept: every call goes to the cloud. A start and a
 * stop are not touched: only the stop path calls them.
 */
export function countedProviders(
  make: ProviderFactory,
  onStatus: () => void,
  onList: () => void,
): ProviderFactory {
  const counted: ProviderFactory = (config, deps) => {
    const machine = make(config, deps);
    return {
      ...machine,
      status: () => {
        onStatus();
        return machine.status();
      },
    };
  };
  const list = make.statuses;
  if (list === undefined) return counted;
  return Object.assign(counted, {
    statuses: (...args: Parameters<NonNullable<ProviderFactory["statuses"]>>) => {
      onList();
      return list(...args);
    },
  });
}
