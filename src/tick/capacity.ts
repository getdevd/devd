import type { Config } from "../core/config.ts";
import { standaloneInstall } from "../core/config.ts";
import type { Store } from "../core/store.ts";
import { takesEngineers } from "../sessions/place.ts";
import { type MachineSize, standaloneSlots } from "../sessions/standalone-slots.ts";

/** The Engineer slots of each machine of the config: its slots, or 0 when it takes no Engineer. */
function engineerSlots(
  config: Config,
  store: Pick<Store, "newestEventOfKind">,
  size?: MachineSize,
): Map<string, number> {
  // A standalone install lists no machine: its one machine, `hq`, runs the default number.
  if (standaloneInstall(config)) return new Map([["hq", standaloneSlots(config, store, size)]]);
  return new Map(
    Object.entries(config.machines ?? {}).map(([alias, m]) => [
      alias,
      takesEngineers(alias, m, config.machines) ? m.slots : 0,
    ]),
  );
}

/**
 * Stores `capacity.set` with `machine` and `slots` for each machine of the config (`hq` and the
 * default number on a standalone install) at the first
 * pass, and again whenever a machine's slots, its Engineer switch or its presence in the config
 * changes. A machine that left the config gets `slots` 0. The fleet report reads these events.
 */
export function capacityStep(
  store: Pick<Store, "eventsOfKind" | "appendEvent" | "newestEventOfKind">,
  config: Config,
  size?: MachineSize,
): void {
  const last = new Map<string, number>();
  for (const e of store.eventsOfKind("capacity.set"))
    if (typeof e.data.machine === "string" && typeof e.data.slots === "number")
      last.set(e.data.machine, e.data.slots);
  const now = engineerSlots(config, store, size);
  for (const [machine, slots] of now)
    if (last.get(machine) !== slots) store.appendEvent("capacity.set", { machine, slots });
  for (const [machine, slots] of last)
    if (!now.has(machine) && slots !== 0) store.appendEvent("capacity.set", { machine, slots: 0 });
}
