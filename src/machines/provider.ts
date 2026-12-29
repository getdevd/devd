import { assertNever } from "../core/result.ts";
import { gceProvider, gceStatuses } from "./gce.ts";
import type { ProviderFactory } from "./types.ts";

export {
  describeProviderError,
  type MachineProvider,
  type ObservedState,
  type ProviderDeps,
  type ProviderError,
  type ProviderFactory,
} from "./types.ts";

export const providerFor: ProviderFactory = Object.assign(
  (config: Parameters<ProviderFactory>[0], deps: Parameters<ProviderFactory>[1]) => {
    switch (config.kind) {
      case "gce":
        return gceProvider(config, deps);
      default:
        return assertNever(config.kind);
    }
  },
  { statuses: gceStatuses },
);
