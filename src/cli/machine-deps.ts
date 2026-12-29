import type { Logger } from "../core/log.ts";
import type { MachineDeps } from "../sessions/machine.ts";
import type { MachineSize } from "../sessions/standalone-slots.ts";
import type { CliDeps } from "./deps.ts";
import { realProbe } from "./probe.ts";

/** What the devd-binary check needs on HQ: the clock, tool lookup, probe and running version. */
export function machineDepsOf(deps: CliDeps, logger: Logger): MachineDeps {
  return {
    clock: deps.clock,
    logger,
    env: deps.env,
    which: deps.which,
    probe: deps.probe ?? realProbe,
    version: deps.version,
  };
}

/** The cores and memory the standalone slot count reads: the probe's, which a test may fake. */
export function machineSizeOf(deps: Pick<CliDeps, "probe">): MachineSize {
  const probe = deps.probe ?? realProbe;
  return { cores: probe.cores, gib: probe.memory_gib };
}
