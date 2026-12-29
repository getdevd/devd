import { availableParallelism, loadavg } from "node:os";

/** What this machine reads for its own 1-minute load and core count. Tests replace `read`. */
export const hostLoad: { read: () => { readonly load1: number; readonly cores: number } } = {
  read: () => ({ load1: loadavg()[0] ?? 0, cores: availableParallelism() }),
};
